import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { EventEmitter } from 'events'
import { PassThrough } from 'stream'
import { checkPlayPath, checkPlayUrl, checkedLookup, fetchPlayUrl, isPrivateAddress, type LookupFn, type RequestFn } from './media'

let dir = '', root = '', state = '', outside = ''
// Stand-in for server.ts assertSendable: refuses anything under the state dir (where the token lives).
const assertSendable = (p: string) => { if (p.startsWith(state + '/')) throw new Error(`refusing to send channel state: ${p}`) }

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-media-'))
  root = join(dir, 'media'); state = join(dir, 'state'); outside = join(dir, 'outside')
  for (const d of [root, state, outside, join(root, 'sub')]) mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'ok.mp3'), 'x')
  writeFileSync(join(root, 'sub', 'deep.ogg'), 'x')
  writeFileSync(join(state, '.env'), 'DISCORD_BOT_TOKEN=fake')
  writeFileSync(join(outside, 'secret.wav'), 'x')
  symlinkSync(join(outside, 'secret.wav'), join(root, 'link-out.wav'))
  symlinkSync(join(state, '.env'), join(root, 'link-env'))
})
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

describe('voice_play paths', () => {
  test('a file under a media root is allowed (and nested dirs)', () => {
    expect(checkPlayPath(join(root, 'ok.mp3'), [root], assertSendable).real).toBe(join(root, 'ok.mp3'))
    expect(checkPlayPath(join(root, 'sub', 'deep.ogg'), [root], assertSendable).real).toBe(join(root, 'sub', 'deep.ogg'))
  })
  test('outside every root is refused', () => {
    expect(() => checkPlayPath(join(outside, 'secret.wav'), [root], assertSendable)).toThrow('outside the voice media roots')
  })
  test('`..` escaping a root is refused (resolved, not string-compared)', () => {
    expect(() => checkPlayPath(join(root, '..', 'outside', 'secret.wav'), [root], assertSendable)).toThrow('outside')
  })
  test('a symlink inside a root that points outside it is refused', () => {
    expect(() => checkPlayPath(join(root, 'link-out.wav'), [root], assertSendable)).toThrow('outside')
  })
  test('assertSendable runs too: the state dir is refused even if it is (mis)configured as a root', () => {
    expect(() => checkPlayPath(join(state, '.env'), [root, state], assertSendable)).toThrow('channel state')
  })
  test('relative paths, missing files, directories and a prefix-sibling root are refused', () => {
    expect(() => checkPlayPath('ok.mp3', [root], assertSendable)).toThrow('absolute')
    expect(() => checkPlayPath(join(root, 'nope.mp3'), [root], assertSendable)).toThrow('cannot resolve')
    expect(() => checkPlayPath(join(root, 'sub'), [root], assertSendable)).toThrow('not a regular file')
    // "/x/media-evil" must not pass as being under "/x/media".
    mkdirSync(root + '-evil', { recursive: true })
    writeFileSync(join(root + '-evil', 'a.mp3'), 'x')
    expect(() => checkPlayPath(join(root + '-evil', 'a.mp3'), [root], assertSendable)).toThrow('outside')
  })
  test('no roots configured = nothing playable', () => {
    expect(() => checkPlayPath(join(root, 'ok.mp3'), [], assertSendable)).toThrow('outside')
  })
})

describe('addresses', () => {
  const priv = ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1',
    '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fe80::1', 'fd00:ec2::254', 'fc00::1', '::ffff:127.0.0.1',
    '::ffff:7f00:1', '64:ff9b::10.0.0.1', '2001:db8::1', 'ff02::1', '::ffff:169.254.169.254', 'not-an-ip']
  const pub = ['1.1.1.1', '8.8.8.8', '172.32.0.1', '151.101.1.69', '2606:4700:4700::1111', '::ffff:8.8.8.8', '2a00:1450:4001::200e']
  for (const ip of priv) test(`${ip} is private`, () => expect(isPrivateAddress(ip)).toBe(true))
  for (const ip of pub) test(`${ip} is public`, () => expect(isPrivateAddress(ip)).toBe(false))
})

describe('voice_play URLs: static checks', () => {
  test('https only; no credentials; no private literals; no local names', () => {
    expect(checkPlayUrl('https://example.com/a.mp3').hostname).toBe('example.com')
    expect(() => checkPlayUrl('http://example.com/a.mp3')).toThrow('only https')
    expect(() => checkPlayUrl('file:///etc/passwd')).toThrow('only https')
    expect(() => checkPlayUrl('ftp://example.com/a')).toThrow('only https')
    expect(() => checkPlayUrl('https://user:pw@example.com/a')).toThrow('credentials')
    expect(() => checkPlayUrl('https://127.0.0.1/a')).toThrow('private')
    expect(() => checkPlayUrl('https://[::1]/a')).toThrow('private')
    expect(() => checkPlayUrl('https://169.254.169.254/latest/meta-data')).toThrow('private')
    expect(() => checkPlayUrl('https://localhost/a')).toThrow('local hostname')
    expect(() => checkPlayUrl('not a url')).toThrow('not a valid URL')
  })
})

describe('voice_play URLs: connect-time checks (DNS rebinding)', () => {
  const resolvesTo = (addrs: string[]): LookupFn => (_h, _o, cb) => cb(null, addrs.map(a => ({ address: a, family: a.includes(':') ? 6 : 4 })))

  test('the lookup the socket uses refuses a name that resolves to a private address', async () => {
    const look = checkedLookup(resolvesTo(['10.0.0.5']))
    const err = await new Promise<Error | null>(r => look('rebind.example', { all: true }, (e: Error | null) => r(e)))
    expect(err?.message).toContain('non-public address 10.0.0.5')
  })
  test('one private answer among public ones refuses the whole name', async () => {
    const look = checkedLookup(resolvesTo(['93.184.216.34', '127.0.0.1']))
    const err = await new Promise<Error | null>(r => look('split.example', { all: true }, (e: Error | null) => r(e)))
    expect(err).not.toBeNull()
  })
  test('public answers pass through in both all:true and single form', async () => {
    const look = checkedLookup(resolvesTo(['93.184.216.34']))
    const all = await new Promise<any>(r => look('ok.example', { all: true }, (_e: unknown, a: unknown) => r(a)))
    expect(all).toEqual([{ address: '93.184.216.34', family: 4 }])
    const one = await new Promise<any>(r => look('ok.example', {}, (_e: unknown, a: unknown, f: unknown) => r([a, f])))
    expect(one).toEqual(['93.184.216.34', 4])
  })

  // A fake https.request: records the hop and whether it would have connected, by invoking the lookup the
  // real socket would call — so the test fails if fetchPlayUrl stops passing the checked lookup.
  type Hop = { status: number; headers?: Record<string, string>; body?: Buffer }
  function fakeRequest(hops: Record<string, Hop>, seen: string[], connected: string[]): RequestFn {
    return ((url: URL, opts: any, cb: (res: any) => void) => {
      const req = new EventEmitter() as any
      req.end = () => {
        seen.push(url.toString())
        opts.lookup(url.hostname, { all: true }, (err: Error | null) => {
          if (err) return req.emit('error', err)
          connected.push(url.hostname)
          const h = hops[url.toString()]
          if (!h) return req.emit('error', new Error('no such hop'))
          const res = new PassThrough() as any
          res.statusCode = h.status
          res.headers = { ...(h.headers ?? {}) }
          cb(res)
          res.end(h.body ?? Buffer.alloc(0))
        })
      }
      req.destroy = (e?: Error) => { if (e) req.emit('error', e) }
      return req
    }) as unknown as RequestFn
  }
  const dns = (map: Record<string, string>): LookupFn => (h, _o, cb) => cb(null, [{ address: map[h] ?? '93.184.216.34', family: 4 }])

  test('a redirect to http is refused, and nothing is fetched from it', async () => {
    const seen: string[] = [], conn: string[] = []
    const req = fakeRequest({ 'https://a.example/x.mp3': { status: 302, headers: { location: 'http://b.example/x.mp3' } } }, seen, conn)
    await expect(fetchPlayUrl('https://a.example/x.mp3', { request: req, lookup: dns({}) })).rejects.toThrow('redirect refused: only https')
    expect(seen).toEqual(['https://a.example/x.mp3'])
  })
  test('a redirect to a name that resolves privately is refused AT CONNECT TIME', async () => {
    const seen: string[] = [], conn: string[] = []
    const req = fakeRequest({
      'https://a.example/x.mp3': { status: 302, headers: { location: 'https://internal.example/x.mp3' } },
      'https://internal.example/x.mp3': { status: 200, body: Buffer.from('secret') },
    }, seen, conn)
    await expect(fetchPlayUrl('https://a.example/x.mp3', { request: req, lookup: dns({ 'internal.example': '169.254.169.254' }) })).rejects.toThrow('non-public')
    expect(conn).toEqual(['a.example'])  // never connected to the internal one
  })
  test('https→https redirect is followed; the body streams', async () => {
    const seen: string[] = [], conn: string[] = []
    const req = fakeRequest({
      'https://a.example/x.mp3': { status: 301, headers: { location: '/y.mp3' } },
      'https://a.example/y.mp3': { status: 200, headers: { 'content-type': 'audio/mpeg' }, body: Buffer.from('audio') },
    }, seen, conn)
    const r = await fetchPlayUrl('https://a.example/x.mp3', { request: req, lookup: dns({}) })
    expect(r.finalUrl).toBe('https://a.example/y.mp3')
    const chunks: Buffer[] = []
    for await (const c of r.stream) chunks.push(c as Buffer)
    expect(Buffer.concat(chunks).toString()).toBe('audio')
  })
  test('size cap: a declared Content-Length over the cap is refused; an undeclared overflow is cut', async () => {
    const seen: string[] = [], conn: string[] = []
    const big = fakeRequest({ 'https://a.example/big': { status: 200, headers: { 'content-length': String(30 * 1024 * 1024) } } }, seen, conn)
    await expect(fetchPlayUrl('https://a.example/big', { request: big, lookup: dns({}) })).rejects.toThrow('too large')
    const sneaky = fakeRequest({ 'https://a.example/sneaky': { status: 200, body: Buffer.alloc(2048, 1) } }, seen, conn)
    const r = await fetchPlayUrl('https://a.example/sneaky', { request: sneaky, lookup: dns({}), maxBytes: 1024 })
    let err = ''
    try { for await (const _ of r.stream) { /* drain */ } } catch (e) { err = (e as Error).message }
    expect(err).toContain('too large')
  })
  test('with the REAL https.request: the runtime calls our lookup, and a loopback answer never connects', async () => {
    // No network: the name is .invalid and the injected resolver answers 127.0.0.1. If the runtime ignored
    // the `lookup` option it would try real DNS and fail with ENOTFOUND instead of our refusal.
    const calls: string[] = []
    const resolver: LookupFn = (h, _o, cb) => { calls.push(h); cb(null, [{ address: '127.0.0.1', family: 4 }]) }
    await expect(fetchPlayUrl('https://voice-test.invalid:9/a.mp3', { lookup: resolver, timeoutMs: 5000 })).rejects.toThrow('non-public address 127.0.0.1')
    expect(calls).toEqual(['voice-test.invalid'])
  })
  test('too many redirects', async () => {
    const hops: Record<string, Hop> = {}
    for (let i = 0; i < 10; i++) hops[`https://a.example/${i}`] = { status: 302, headers: { location: `https://a.example/${i + 1}` } }
    await expect(fetchPlayUrl('https://a.example/0', { request: fakeRequest(hops, [], []), lookup: dns({}) })).rejects.toThrow('too many redirects')
  })
})
