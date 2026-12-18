/**
 * voice_play's inputs (plan §2.5): a local path or an https URL, never handed to ffmpeg as-is.
 *
 * PATH: absolute, must pass the plugin's assertSendable (which refuses the channel state dir — the bot
 * token's .env and access.json live there) and must resolve, symlinks and `..` included, under one of the
 * allowlisted media roots. The plugin opens it and streams the bytes to ffmpeg.
 *
 * URL: https only, no credentials, redirects followed by hand and only to https, and every connection
 * goes to an address checked AT CONNECT TIME: the request's own DNS lookup refuses private, loopback,
 * link-local and other non-public results. Checking a name up front and letting the HTTP client resolve
 * it again later is the DNS-rebinding gap; doing the check inside the lookup the socket uses closes it.
 * Body capped at 25 MB, streamed.
 */

import { createReadStream, realpathSync, statSync } from 'fs'
import { lookup as dnsLookup } from 'dns'
import https from 'https'
import { isIP } from 'net'
import { isAbsolute, sep } from 'path'
import { PassThrough, type Readable } from 'stream'

export const MAX_PLAY_URL_BYTES = 25 * 1024 * 1024
export const MAX_PLAY_FILE_BYTES = 200 * 1024 * 1024
export const MAX_REDIRECTS = 5

// ── addresses ──────────────────────────────────────────────────────────────────────────────────────

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0
}
const v4Blocks: Array<[string, number]> = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]
function v4Private(ip: string): boolean {
  const n = v4ToInt(ip)
  return v4Blocks.some(([base, bits]) => ((n ^ v4ToInt(base)) >>> (32 - bits)) === 0)
}

/** Expand an IPv6 address to 8 groups of 16 bits (handles `::` and a trailing dotted-quad). null if malformed. */
function v6Groups(ip: string): number[] | null {
  let s = ip.toLowerCase().split('%')[0]!
  let tail: number[] = []
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s)
  if (m) {
    if (isIP(m[2]!) !== 4) return null
    const n = v4ToInt(m[2]!)
    tail = [n >>> 16, n & 0xffff]
    s = m[1]!.endsWith('::') ? m[1]! : m[1]!.slice(0, -1)
  }
  const dbl = s.indexOf('::')
  if (dbl !== s.lastIndexOf('::')) return null
  const parse = (part: string) => (part === '' ? [] : part.split(':').map(x => (/^[0-9a-f]{1,4}$/.test(x) ? parseInt(x, 16) : NaN)))
  let groups: number[]
  if (dbl >= 0) {
    const h = parse(s.slice(0, dbl)), r = parse(s.slice(dbl + 2))
    const fill = 8 - h.length - r.length - tail.length
    if (fill < 1) return null
    groups = [...h, ...new Array<number>(fill).fill(0), ...r, ...tail]
  } else {
    groups = [...parse(s), ...tail]
  }
  if (groups.length !== 8 || groups.some(g => !Number.isFinite(g))) return null
  return groups
}

/** True for any address a server-side fetch must never reach: private, loopback, link-local, CGNAT, multicast, reserved, documentation. */
export function isPrivateAddress(ip: string): boolean {
  const fam = isIP(ip)
  if (fam === 4) return v4Private(ip)
  if (fam !== 6) return true // not an IP at all: refuse rather than guess
  const g = v6Groups(ip)
  if (!g) return true
  const embeddedV4 = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`
  if (g.every(x => x === 0)) return true                                   // ::
  if (g.slice(0, 7).every(x => x === 0) && g[7] === 1) return true          // ::1
  if (g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) return v4Private(embeddedV4(g[6]!, g[7]!)) // ::ffff:a.b.c.d
  if (g.slice(0, 6).every(x => x === 0)) return true                        // ::a.b.c.d (deprecated compat)
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return v4Private(embeddedV4(g[6]!, g[7]!)) // NAT64
  if ((g[0]! & 0xfe00) === 0xfc00) return true                              // fc00::/7 unique local (incl. AWS fd00:ec2::254)
  if ((g[0]! & 0xffc0) === 0xfe80) return true                              // fe80::/10 link-local
  if ((g[0]! & 0xffc0) === 0xfec0) return true                              // fec0::/10 site-local (deprecated)
  if ((g[0]! & 0xff00) === 0xff00) return true                              // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true                       // 2001:db8::/32 documentation
  if (g[0] === 0x2002) return v4Private(embeddedV4(g[1]!, g[2]!))           // 6to4 wraps an IPv4
  if (g[0] === 0x2001 && g[1] === 0) return true                            // Teredo
  return false
}

// ── paths ──────────────────────────────────────────────────────────────────────────────────────────

/**
 * Check a voice_play path. Returns the realpath to open. `assertSendable` is the plugin's own guard,
 * passed in so this module cannot drift from what `reply` refuses.
 */
export function checkPlayPath(path: string, roots: readonly string[], assertSendable: (p: string) => void): { real: string; size: number } {
  if (typeof path !== 'string' || !path) throw new Error('path is required')
  if (!isAbsolute(path)) throw new Error(`path must be absolute: ${path}`)
  assertSendable(path)
  let real: string
  try { real = realpathSync(path) } catch (e) { throw new Error(`cannot resolve ${path}: ${(e as Error).message}`) }
  const realRoots: string[] = []
  for (const r of roots) { try { realRoots.push(realpathSync(r)) } catch { /* an absent root allows nothing */ } }
  if (!realRoots.some(r => real === r || real.startsWith(r + sep))) {
    throw new Error(`${path} is outside the voice media roots (${roots.join(', ') || 'none configured'})`)
  }
  const st = statSync(real)
  if (!st.isFile()) throw new Error(`${path} is not a regular file`)
  if (st.size > MAX_PLAY_FILE_BYTES) throw new Error(`${path} is too large (${(st.size / 1048576).toFixed(1)} MB, max ${MAX_PLAY_FILE_BYTES / 1048576} MB)`)
  return { real, size: st.size }
}

export function openPlayFile(real: string): Readable {
  return createReadStream(real)
}

// ── URLs ───────────────────────────────────────────────────────────────────────────────────────────

/** Static checks on a URL (each redirect hop gets them too). Returns the parsed URL. */
export function checkPlayUrl(raw: string): URL {
  let u: URL
  try { u = new URL(raw) } catch { throw new Error(`not a valid URL: ${JSON.stringify(raw)}`) }
  if (u.protocol !== 'https:') throw new Error(`only https URLs can be played (got ${u.protocol.replace(':', '')})`)
  if (u.username || u.password) throw new Error('URLs with embedded credentials are refused')
  const host = u.hostname.replace(/^\[|\]$/g, '')
  if (!host) throw new Error('URL has no host')
  if (isIP(host) && isPrivateAddress(host)) throw new Error(`refusing a private/loopback/link-local address: ${host}`)
  if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw new Error(`refusing a local hostname: ${host}`)
  return u
}

export type LookupFn = (hostname: string, options: { all: true }, cb: (err: Error | null, addresses: Array<{ address: string; family: number }>) => void) => void

/**
 * The lookup the socket actually uses. Every resolved address must be public; one private answer refuses
 * the whole name (a split answer is the rebinding trick, and there is no safe way to pick).
 */
export function checkedLookup(base: LookupFn = dnsLookup as unknown as LookupFn) {
  return (hostname: string, options: unknown, cb: (...a: any[]) => void) => {
    const wantAll = typeof options === 'object' && options !== null && (options as { all?: boolean }).all === true
    base(hostname, { all: true }, (err, addrs) => {
      if (err) return cb(err)
      const list = Array.isArray(addrs) ? addrs : []
      const bad = list.find(a => isPrivateAddress(a.address))
      if (list.length === 0) return cb(Object.assign(new Error(`no addresses for ${hostname}`), { code: 'ENOTFOUND' }))
      if (bad) return cb(Object.assign(new Error(`refusing ${hostname}: resolves to non-public address ${bad.address}`), { code: 'EVOICEPRIVATE' }))
      if (wantAll) return cb(null, list)
      return cb(null, list[0]!.address, list[0]!.family)
    })
  }
}

export type RequestFn = typeof https.request

/**
 * GET an https URL as a stream, following redirects by hand (https only, at most MAX_REDIRECTS), with
 * the checked lookup on every hop and a byte cap. Resolves once the final response's headers arrive.
 */
export function fetchPlayUrl(raw: string, opts: {
  maxBytes?: number
  lookup?: LookupFn
  request?: RequestFn
  timeoutMs?: number
} = {}): Promise<{ stream: Readable; finalUrl: string; contentType: string | null }> {
  const maxBytes = opts.maxBytes ?? MAX_PLAY_URL_BYTES
  const request = opts.request ?? https.request
  const lookup = checkedLookup(opts.lookup)
  const timeoutMs = opts.timeoutMs ?? 15_000
  const hop = (url: URL, left: number): Promise<{ stream: Readable; finalUrl: string; contentType: string | null }> =>
    new Promise((resolve, reject) => {
      const req = request(url, {
        method: 'GET',
        lookup: lookup as never,
        headers: { 'user-agent': 'claude-channel-discord-voice', accept: 'audio/*,*/*;q=0.5' },
        timeout: timeoutMs,
      }, res => {
        const status = res.statusCode ?? 0
        if (status >= 300 && status < 400 && res.headers.location) {
          res.resume()
          if (left <= 0) return reject(new Error(`too many redirects (max ${MAX_REDIRECTS})`))
          let next: URL
          try { next = checkPlayUrl(new URL(res.headers.location, url).toString()) } catch (e) { return reject(new Error(`redirect refused: ${(e as Error).message}`)) }
          return hop(next, left - 1).then(resolve, reject)
        }
        if (status !== 200) { res.resume(); return reject(new Error(`HTTP ${status} from ${url.host}`)) }
        const declared = Number(res.headers['content-length'] ?? NaN)
        if (Number.isFinite(declared) && declared > maxBytes) {
          res.destroy()
          return reject(new Error(`too large: ${(declared / 1048576).toFixed(1)} MB (max ${maxBytes / 1048576} MB)`))
        }
        const out = new PassThrough()
        let seen = 0
        res.on('data', (c: Buffer) => {
          seen += c.length
          if (seen > maxBytes) {
            res.destroy()
            out.destroy(new Error(`too large: exceeded ${maxBytes / 1048576} MB while downloading`))
            return
          }
          if (!out.write(c)) { res.pause(); out.once('drain', () => res.resume()) }
        })
        res.on('end', () => out.end())
        res.on('error', e => out.destroy(e))
        resolve({ stream: out, finalUrl: url.toString(), contentType: (res.headers['content-type'] as string | undefined) ?? null })
      })
      req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs} ms`)))
      req.on('error', reject)
      req.end()
    })
  let first: URL
  try { first = checkPlayUrl(raw) } catch (e) { return Promise.reject(e) }
  return hop(first, MAX_REDIRECTS)
}

/** Overall limit on fetching one voice_play URL (connect + headers + the whole body). */
export const PLAY_DOWNLOAD_DEADLINE_MS = 60_000

/**
 * Download a voice_play URL IN FULL (≤ 25 MB) before it plays, with an overall deadline. Done when the item's
 * turn in the queue comes: no socket is ever held open while other audio plays, so nothing in the queue can
 * die on an idle timeout and wedge the player. Every hop still goes through the connect-time address check.
 */
export async function downloadPlayUrl(raw: string, opts: Parameters<typeof fetchPlayUrl>[1] & { deadlineMs?: number } = {}): Promise<Buffer> {
  const deadline = opts.deadlineMs ?? PLAY_DOWNLOAD_DEADLINE_MS
  let timer: ReturnType<typeof setTimeout> | null = null
  let stream: Readable | null = null
  const work = (async () => {
    const r = await fetchPlayUrl(raw, opts)
    stream = r.stream
    const parts: Buffer[] = []
    for await (const c of r.stream) parts.push(c as Buffer)
    return Buffer.concat(parts)
  })()
  const timeout = new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error(`download did not finish within ${deadline / 1000} s`)), deadline) })
  try {
    return await Promise.race([work, timeout])
  } catch (e) {
    try { (stream as Readable | null)?.destroy() } catch {}
    work.catch(() => {})
    throw e
  } finally {
    if (timer) clearTimeout(timer)
  }
}

