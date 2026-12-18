/**
 * The voice QA log (plan §2.10): event-sourced JSON lines, one record per fact, written when the fact is
 * known. A crash keeps everything written up to that point; the report joins records by id afterwards.
 *
 * Lives in a 0700 dir OUTSIDE every git work tree (config.ts ensureQaDir refuses otherwise), file 0600,
 * kept `days` days (audio `audioDays`). `/voice forget` removes one person's records and audio now.
 *
 * Never written: the Gemini key, a keyed URL, an opted-out person's words. An opted-out speaker leaves only
 * an `optout` record (user id, start, length) so a reviewer can see why their speech went unhandled.
 */

import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'fs'
import { join } from 'path'

export type QaKind =
  | 'session' | 'utterance' | 'transcript' | 'outcome' | 'delivery' | 'turn'
  | 'response' | 'playback' | 'optout' | 'error' | 'inbound'

export type QaRecord = { kind: QaKind; ts: string } & Record<string, unknown>

export const QA_FILE = 'voice-qa.jsonl'
export const AUDIO_DIR = 'audio'

export class QaLog {
  readonly dir: string
  readonly file: string
  readonly audioDir: string
  private days: number
  private audioDays: number
  private now: () => number
  private onError: (msg: string) => void
  private broken = false

  constructor(opts: { dir: string; days: number; audioDays: number; now?: () => number; onError?: (msg: string) => void }) {
    this.dir = opts.dir
    this.file = join(opts.dir, QA_FILE)
    this.audioDir = join(opts.dir, AUDIO_DIR)
    this.days = opts.days
    this.audioDays = opts.audioDays
    this.now = opts.now ?? Date.now
    this.onError = opts.onError ?? (() => {})
  }

  /** Append one record. Never throws: QA must not break voice. A failure is reported once, then retried per write. */
  write(kind: QaKind, fields: Record<string, unknown>): QaRecord {
    const rec = { kind, ts: new Date(this.now()).toISOString(), ...fields } as QaRecord
    try {
      appendFileSync(this.file, JSON.stringify(rec) + '\n', { mode: 0o600 })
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

  readAll(): QaRecord[] {
    return readQaRecords(this.file)
  }

  private rewrite(keep: QaRecord[]): void {
    const tmp = this.file + '.tmp'
    writeFileSync(tmp, keep.map(r => JSON.stringify(r)).join('\n') + (keep.length ? '\n' : ''), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, this.file)
  }

  /** Drop records older than `days` and audio older than `audioDays`. Returns what was removed. */
  prune(): { records: number; audio: number } {
    const now = this.now()
    const cutoff = now - this.days * 86_400_000
    let removed = 0
    if (existsSync(this.file)) {
      const all = this.readAll()
      const keep = all.filter(r => Date.parse(r.ts) >= cutoff)
      removed = all.length - keep.length
      if (removed > 0) this.rewrite(keep)
    }
    let audio = 0
    const aCut = now - this.audioDays * 86_400_000
    if (existsSync(this.audioDir)) {
      for (const f of readdirSync(this.audioDir)) {
        const p = join(this.audioDir, f)
        try {
          if (statSync(p).mtimeMs < aCut) { unlinkSync(p); audio++ }
        } catch { /* raced with another prune */ }
      }
    }
    return { records: removed, audio }
  }

  /**
   * Delete one person's records now: everything carrying their user_id, every record about one of their
   * utterances (transcript/outcome by id), deliveries built from their utterances, and their audio files.
   * The bot's own `response`/`playback` records stay: they are the bot's words, not theirs.
   */
  forget(userId: string): { records: number; audio: number } {
    const all = this.readAll()
    const ids = new Set<string>()
    for (const r of all) if (r.user_id === userId && typeof r.id === 'string') ids.add(r.id)
    const mine = (r: QaRecord) =>
      r.user_id === userId ||
      (typeof r.id === 'string' && ids.has(r.id)) ||
      (r.kind === 'delivery' && Array.isArray(r.utterance_ids) && (r.utterance_ids as unknown[]).some(u => typeof u === 'string' && ids.has(u)))
    const keep = all.filter(r => !mine(r))
    const removed = all.length - keep.length
    if (removed > 0) this.rewrite(keep)
    let audio = 0
    for (const id of ids) {
      const p = join(this.audioDir, `${id}.ogg`)
      try { unlinkSync(p); audio++ } catch { /* no audio kept for this one */ }
    }
    return { records: removed, audio }
  }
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
