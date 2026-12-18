/**
 * Turn records for QA (plan §2.10 `turn`): when did a Claude turn start and stop around a delivery?
 *
 * The plugin's hooks already write this: UserPromptSubmit REPLACES the presence sequence file
 * (presence-status.sh --start), Stop / SubagentStop / SessionEnd APPEND an idle line, and
 * StopFailure(rate_limit) raises the quota alarm. So rather than add hooks (which every bot would run,
 * voice or not), this observes that file while a voice session is up.
 *
 * LIMITS, stated so the report does not overclaim: the file is only written when DISCORD_PRESENCE_ACTIVITY
 * or DISCORD_PRESENCE_TYPING is 1 (otherwise turn_running is null = unknown), an idle line can also come
 * from a SUBAGENT stopping, and polling at 500 ms can merge a very short turn's start and stop.
 */

import { readFileSync } from 'fs'

const isIdleLine = (l: string) => l.includes('💤')

export type TurnEvent = 'UserPromptSubmit' | 'Stop'

/** Pure: what changed between two reads of the presence sequence file. */
export function presenceTurnEvents(prev: string | null, raw: string | null): TurnEvent[] {
  if (raw === null || raw === prev) return []
  const lines = raw.split('\n').map(l => l.trim()).filter(Boolean)
  const prevLines = (prev ?? '').split('\n').map(l => l.trim()).filter(Boolean)
  const out: TurnEvent[] = []
  const replaced = prev === null || !raw.startsWith(prev)
  let fresh = lines
  if (replaced) {
    if (prev !== null && lines.length > 0) out.push('UserPromptSubmit')
  } else {
    fresh = lines.slice(prevLines.length)
  }
  if (fresh.some(isIdleLine) && (replaced ? prev !== null : true)) out.push('Stop')
  return out
}

export class TurnObserver {
  private file: string
  private quota: () => boolean
  private now: () => number
  private last: string | null = null
  private seenFile = false
  private running: boolean | null = null
  private lastStopAt: number | null = null
  private lastQuota = false
  private timer: unknown = null

  constructor(file: string, quotaAlarm: () => boolean, now: () => number) {
    this.file = file
    this.quota = quotaAlarm
    this.now = now
  }

  private read(): string | null {
    try { const r = readFileSync(this.file, 'utf8'); this.seenFile = true; return r } catch { return null }
  }

  start(emit: (rec: Record<string, unknown>) => void, timers: { setRepeat(fn: () => void, ms: number): unknown }): void {
    if (this.timer !== null) return
    this.last = this.read()
    this.lastQuota = this.quota()
    if (this.last !== null) {
      const lines = this.last.split('\n').map(l => l.trim()).filter(Boolean)
      this.running = lines.length > 0 && !isIdleLine(lines[lines.length - 1]!)
    }
    this.timer = timers.setRepeat(() => this.poll(emit), 500)
  }

  stop(timers: { clearRepeat(t: unknown): void }): void {
    if (this.timer !== null) timers.clearRepeat(this.timer)
    this.timer = null
  }

  poll(emit: (rec: Record<string, unknown>) => void): void {
    const raw = this.read()
    for (const ev of presenceTurnEvents(this.last, raw)) {
      emit({ event: ev, source: 'presence-file' })
      if (ev === 'UserPromptSubmit') this.running = true
      if (ev === 'Stop') { this.running = false; this.lastStopAt = this.now() }
    }
    if (raw !== null) this.last = raw
    const q = this.quota()
    if (q && !this.lastQuota) { emit({ event: 'StopFailure', source: 'quota-alarm' }); this.running = false }
    this.lastQuota = q
  }

  health(): { turn_running: boolean | null; last_stop_at: string | null } {
    return {
      turn_running: this.seenFile ? this.running : null,
      last_stop_at: this.lastStopAt === null ? null : new Date(this.lastStopAt).toISOString(),
    }
  }
}
