/**
 * The voice QA log (plan §2.10): event-sourced JSON lines, one record per fact, written when the fact is
 * known. A crash keeps everything written up to that point; the report joins records by id afterwards.
 *
 * Lives in a 0700 dir OUTSIDE every git work tree (config.ts ensureQaDir refuses otherwise), file 0600,
 * kept `days` days (audio `audioDays`; saved reports `days` too). `/voice forget` removes one person's
 * records, scrubs their id from everyone else's, deletes their audio and every saved report (reports are
 * derived and may quote them), and runs without blocking the event loop.
 *
 * Never written: the Gemini key, a keyed URL, an opted-out person's words. An opted-out speaker leaves only
 * an `optout` record (user id, start, length) so a reviewer can see why their speech went unhandled.
 */

import { appendFileSync, chmodSync, closeSync, createReadStream, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { createInterface } from 'readline'
import { randomBytes } from 'crypto'
import { join } from 'path'

export type QaKind =
  | 'session' | 'utterance' | 'transcript' | 'outcome' | 'delivery' | 'turn'
  | 'response' | 'playback' | 'optout' | 'error' | 'inbound'
  /** A /voice forget ran: counts only, never who. */
  | 'forget'

export type QaRecord = { kind: QaKind; ts: string } & Record<string, unknown>

export const QA_FILE = 'voice-qa.jsonl'
export const AUDIO_DIR = 'audio'
export const REPORTS_DIR = 'reports'
export const SALT_FILE = '.redact-salt'

/** True unless the file exists, is non-empty and does not end in a newline (a torn last write). */
function endsClean(file: string): boolean {
  try {
    const fd = openSync(file, 'r')
    try {
      const size = fstatSync(fd).size
      if (size === 0) return true
      const b = Buffer.alloc(1)
      readSync(fd, b, 0, 1, size - 1)
      return b[0] === 0x0a
    } finally { closeSync(fd) }
  } catch { return true }
}

export class QaLog {
  readonly dir: string
  readonly file: string
  readonly audioDir: string
  readonly reportsDir: string
  private days: number
  private audioDays: number
  private now: () => number
  private onError: (msg: string) => void
  private broken = false
  /** While a rewrite (forget/prune) is in progress, appends are held here and replayed — filtered — after it. */
  private held: QaRecord[] | null = null
  /** forget and prune both rewrite the file: they run one at a time, in order. */
  private chain: Promise<unknown> = Promise.resolve()

  constructor(opts: { dir: string; days: number; audioDays: number; now?: () => number; onError?: (msg: string) => void }) {
    this.dir = opts.dir
    this.file = join(opts.dir, QA_FILE)
    this.audioDir = join(opts.dir, AUDIO_DIR)
    this.reportsDir = join(opts.dir, REPORTS_DIR)
    this.days = opts.days
    this.audioDays = opts.audioDays
    this.now = opts.now ?? Date.now
    this.onError = opts.onError ?? (() => {})
  }

  /** The per-dir secret mixed into redaction hashes, so a short utterance cannot be looked up by its hash. */
  salt(): string {
    return readOrCreateSalt(this.dir)
  }

  /** Append one record. Never throws: QA must not break voice. A failure is reported once, then retried per write. */
  write(kind: QaKind, fields: Record<string, unknown>): QaRecord {
    const rec = { kind, ts: new Date(this.now()).toISOString(), ...fields } as QaRecord
    if (this.held) { this.held.push(rec); return rec }
    const line = JSON.stringify(rec) + '\n'
    try {
      // After a torn write (disk full, power loss, another writer) the file does not end in a newline; without
      // this prefix the next record would be glued to the torn one and lost with it. Checked on EVERY write (one
      // 1-byte read): a tear this instance did not cause would otherwise go unseen.
      appendFileSync(this.file, (endsClean(this.file) ? '' : '\n') + line, { mode: 0o600 })
      this.broken = false
    } catch (e) {
      if (!this.broken) this.onError(`voice QA write failed: ${(e as Error).message}`)
      this.broken = true
    }
    return rec
  }

  /** Keep an utterance's Ogg (only when the channel's qaAudio is on). Returns the file name recorded in QA. */
  saveAudio(id: string, ogg: Buffer): string | null {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null
    try {
      mkdirSync(this.audioDir, { recursive: true, mode: 0o700 })
      const name = `${id}.ogg`
      writeFileSync(join(this.audioDir, name), ogg, { mode: 0o600 })
      return name
    } catch (e) {
      this.onError(`voice QA audio write failed: ${(e as Error).message}`)
      return null
    }
  }

  /** Delete one utterance's saved audio, if any (opt-out mid-STT). */
  deleteAudio(id: string): boolean {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return false
    try { unlinkSync(join(this.audioDir, `${id}.ogg`)); return true } catch { return false }
  }

  readAll(): QaRecord[] {
    return readQaRecords(this.file)
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn)
    this.chain = run.catch(() => {})
    return run
  }

  /**
   * Stream the log through `map` (null = drop the record) into a new file and rename it over the old one.
   * Records appended meanwhile are held and replayed through the same `map` afterwards, so a rewrite neither
   * loses them nor lets them escape it.
   */
  private async rewriteStream(map: (r: QaRecord) => QaRecord | null): Promise<{ removed: number; changed: number }> {
    let removed = 0, changed = 0
    const apply = (r: QaRecord): QaRecord | null => {
      const m = map(r)
      if (m === null) { removed++; return null }
      if (m !== r) changed++
      return m
    }
    this.held = []
    const tmp = this.file + '.tmp'
    const out: string[] = []
    try {
      await eachRecord(this.file, r => { const m = apply(r); if (m) out.push(JSON.stringify(m)) })
      writeFileSync(tmp, out.join('\n') + (out.length ? '\n' : ''), { mode: 0o600 })
      chmodSync(tmp, 0o600)
      renameSync(tmp, this.file)
    } finally {
      const held = this.held ?? []
      this.held = null
      for (const r of held) {
        const m = apply(r)
        if (!m) continue
        try { appendFileSync(this.file, JSON.stringify(m) + '\n', { mode: 0o600 }) } catch (e) { this.onError(`voice QA write failed: ${(e as Error).message}`) }
      }
    }
    return { removed, changed }
  }

  private pruneDir(dir: string, cutoff: number): number {
    let n = 0
    if (!existsSync(dir)) return 0
    for (const f of readdirSync(dir)) {
      const p = join(dir, f)
      try { if (statSync(p).mtimeMs < cutoff) { unlinkSync(p); n++ } } catch { /* raced */ }
    }
    return n
  }

  /**
   * Drop records and saved reports older than `days`, audio older than `audioDays`. Streams the log (no
   * whole-file parse on the event loop) and rewrites it only if something is old enough to go.
   */
  prune(): Promise<{ records: number; audio: number; reports: number }> {
    return this.serial(async () => {
      const now = this.now()
      const cutoff = now - this.days * 86_400_000
      let removed = 0
      if (existsSync(this.file)) {
        let old = 0
        await eachRecord(this.file, r => { if (Date.parse(r.ts) < cutoff) old++ })
        if (old > 0) removed = (await this.rewriteStream(r => (Date.parse(r.ts) < cutoff ? null : r))).removed
      }
      const audio = this.pruneDir(this.audioDir, now - this.audioDays * 86_400_000)
      const reports = this.pruneDir(this.reportsDir, cutoff)
      return { records: removed, audio, reports }
    })
  }

  /** Records with ts >= since, streamed (the digest needs a day, not the whole log in memory). */
  async recordsSince(since: number): Promise<QaRecord[]> {
    const out: QaRecord[] = []
    if (!existsSync(this.file)) return out
    await eachRecord(this.file, r => { if (Date.parse(r.ts) >= since) out.push(r) })
    return out
  }

  /**
   * Delete one person's records now: everything carrying their user_id, every record about one of their
   * utterances (by id), deliveries built from their utterances; scrub their id out of the records that stay
   * (presence lists, notice text, interrupted_by, to_user_id); delete their audio — and, if anything of
   * theirs was there, every saved report (reports are derived and may quote them). Streams the file,
   * yields to the event loop, runs after any forget/prune already running, and filters records written
   * while it runs too.
   */
  forget(userId: string): Promise<{ records: number; scrubbed: number; audio: number; reports: number }> {
    return this.serial(async () => {
      if (!existsSync(this.file)) return { records: 0, scrubbed: 0, audio: 0, reports: 0 }
      // Pass 1: their utterance ids.
      const ids = new Set<string>()
      await eachRecord(this.file, r => { if (r.user_id === userId && typeof r.id === 'string') ids.add(r.id) })
      const mine = (r: QaRecord) => {
        if (r.user_id === userId && typeof r.id === 'string') ids.add(r.id)
        return r.user_id === userId ||
          (typeof r.id === 'string' && ids.has(r.id)) ||
          (r.kind === 'delivery' && Array.isArray(r.utterance_ids) && (r.utterance_ids as unknown[]).some(u => typeof u === 'string' && ids.has(u)))
      }
      // Pass 2: rewrite.
      const { removed, changed } = await this.rewriteStream(r => (mine(r) ? null : scrubUser(r, userId)))
      let audio = 0
      for (const id of ids) {
        try { unlinkSync(join(this.audioDir, `${id}.ogg`)); audio++ } catch { /* no audio kept for this one */ }
      }
      const reports = removed + changed + audio > 0 ? this.deleteReports() : 0
      return { records: removed, scrubbed: changed, audio, reports }
    })
  }

  private deleteReports(): number {
    let n = 0
    if (!existsSync(this.reportsDir)) return 0
    for (const f of readdirSync(this.reportsDir)) { try { unlinkSync(join(this.reportsDir, f)); n++ } catch { /* raced */ } }
    return n
  }
}

/** Remove a user id from a record that stays (someone else's): lists, mentions, interrupted_by, to_user_id. */
export function scrubUser(r: QaRecord, userId: string): QaRecord {
  let changed = false
  const out: Record<string, unknown> = { ...r }
  for (const [k, v] of Object.entries(r)) {
    if (Array.isArray(v) && v.includes(userId)) { out[k] = v.map(x => (x === userId ? '[forgotten]' : x)); changed = true }
    else if (typeof v === 'string' && v.includes(userId)) { out[k] = v.split(`<@${userId}>`).join('[forgotten]').split(userId).join('[forgotten]'); changed = true }
  }
  return changed ? (out as QaRecord) : r
}

async function eachRecord(file: string, fn: (r: QaRecord) => void): Promise<void> {
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line)
      if (r && typeof r === 'object' && typeof r.kind === 'string' && typeof r.ts === 'string') fn(r as QaRecord)
    } catch { /* torn line */ }
  }
}

export function readOrCreateSalt(dir: string): string {
  const p = join(dir, SALT_FILE)
  try { const s = readFileSync(p, 'utf8').trim(); if (/^[0-9a-f]{32}$/.test(s)) return s } catch { /* create */ }
  const s = randomBytes(16).toString('hex')
  try { writeFileSync(p, s + '\n', { mode: 0o600 }) } catch { /* unwritable: an in-memory salt still prevents lookup */ }
  return s
}

export function readQaRecords(file: string): QaRecord[] {
  let raw: string
  try { raw = readFileSync(file, 'utf8') } catch { return [] }
  const out: QaRecord[] = []
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue
    try {
      const r = JSON.parse(line)
      if (r && typeof r === 'object' && typeof r.kind === 'string' && typeof r.ts === 'string') out.push(r as QaRecord)
    } catch { /* a torn last line after a crash */ }
  }
  return out
}
