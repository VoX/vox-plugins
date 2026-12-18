/**
 * What happens to a transcribed utterance (plan §2.4): merge, address check, dunk, rate cap, deliver.
 *
 * One planner per voice session (one channel). Pure decision logic over an injected clock, timers and
 * callbacks, so every rule here runs under test without a connection.
 *
 *  - MERGE: fragments from one speaker less than mergeMs apart become one delivery. A group is held until
 *    mergeMs after its last fragment ended, and longer if that speaker already has a newer utterance in
 *    flight that started inside the gap (it will join the group when its transcript arrives). BOUNDED: a
 *    group is flushed once it has MAX_GROUP_FRAGMENTS fragments or MAX_GROUP_CHARS characters, or once its
 *    first name-matched fragment ended NAMED_HOLD_MS ago — so a question is not held hostage by a speaker
 *    who keeps talking to other people, and their chatter is not delivered with it.
 *  - ADDRESSED: any fragment named the bot (voice.names, ≥ 0.85), or the speaker is the person being
 *    answered and the group began inside their follow-up window.
 *  - EVERYTHING (deliver: "all", once the notice saying so is up): speech nobody addressed to the bot is
 *    delivered too, marked addressedBy 'none', and the rate cap does not apply -- it would drop speech.
 *  - DUNK: a dunked channel drops it unless allow_mentions is set AND the bot was named (a follow-up is
 *    not a mention).
 *  - RATE CAP (deliver: "addressed"): at most one delivery per 3 s per channel; the rest are `rate_capped`.
 *
 * Every fragment gets exactly one outcome: delivered / deliver_failed for a group's first fragment,
 * merged_into:<first id> for the rest, or not_addressed / dunked / rate_capped for each.
 */

import { voiceDunkVerdict, type DunkLike } from './access'

/** The merge gap when the caller does not set one (DISCORD_VOICE_MERGE_MS sets it in a session). */
export const MERGE_GAP_MS = 1200
export const RATE_CAP_MS = 3000
export const FOLLOWUP_MS = 30_000
export const MAX_GROUP_FRAGMENTS = 6
export const MAX_GROUP_CHARS = 600
export const NAMED_HOLD_MS = 5_000

export type Fragment = {
  id: string
  userId: string
  user: string
  start: number
  end: number
  text: string
  nameMatched: boolean
  /** Nothing but the bot's name ("tinyclaw…"): someone getting its attention, with the question still to come. */
  nameOnly?: boolean
}

export type DeliveryGroup = {
  userId: string
  user: string
  fragments: Fragment[]
  addressedBy: 'name' | 'followup' | 'none'
}

export type PlannerDeps = {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  mergeMs?: number
  /** True while everything said is delivered, named or not. Read at delivery time. */
  everything?(): boolean
  /**
   * True if this speaker has an utterance still open or still in STT that lies within the merge gap of the
   * held span [from, to] — before it (an older utterance whose STT is slower) or after it (a newer one).
   */
  speakerBusy(userId: string, from: number, to: number): boolean
  dunk(): DunkLike
  /** Until when this speaker is inside a follow-up window (Infinity while their answer plays), or null. */
  followup(userId: string): number | null
  /** Write the delivery record, send the notification. Resolves true if it was handed to Claude. */
  deliver(group: DeliveryGroup): Promise<boolean>
  /** userId: the speaker, so every outcome record names whose speech it was (for /voice forget). */
  outcome(id: string, outcome: string, userId: string): void
}

type Held = { fragments: Fragment[]; firstStart: number; lastEnd: number; timer: unknown }

export class DeliveryPlanner {
  private held = new Map<string, Held>()
  private lastDeliveryAt = -Infinity
  private deps: PlannerDeps
  private gap: number

  constructor(deps: PlannerDeps) {
    this.deps = deps
    this.gap = deps.mergeMs ?? MERGE_GAP_MS
  }

  /**
   * A transcript that survived classification. Joins a held group from the same speaker if it lies within
   * the merge gap of it on EITHER side — STT can finish out of order — and is kept in speaking order.
   */
  add(f: Fragment): void {
    const h = this.held.get(f.userId)
    if (h && f.start - h.lastEnd < this.gap && h.firstStart - f.end < this.gap) {
      h.fragments.push(f)
      h.fragments.sort((a, b) => a.start - b.start)
      h.firstStart = Math.min(h.firstStart, f.start)
      h.lastEnd = Math.max(h.lastEnd, f.end)
      if (this.full(h)) { void this.flushNow(f.userId); return }
      this.schedule(f.userId, h)
      return
    }
    if (h) void this.flushNow(f.userId)
    const fresh: Held = { fragments: [f], firstStart: f.start, lastEnd: f.end, timer: null }
    this.held.set(f.userId, fresh)
    this.schedule(f.userId, fresh)
  }

  /** An utterance from this speaker ended without a transcript (dropped): re-check a held group. */
  poke(userId: string): void {
    const h = this.held.get(userId)
    if (h) this.schedule(userId, h)
  }

  /** Discard a speaker's held fragments with `outcome` (opt-out): nothing held is ever delivered afterwards. */
  dropUser(userId: string, outcome: string): number {
    const h = this.held.get(userId)
    if (!h) return 0
    this.held.delete(userId)
    if (h.timer !== null) this.deps.clearTimer(h.timer)
    for (const f of h.fragments) this.deps.outcome(f.id, outcome, f.userId)
    return h.fragments.length
  }

  /** Discard everything held (the session is leaving): leaving never flushes speech to Claude. */
  dropAll(outcome: string): void {
    for (const u of [...this.held.keys()]) this.dropUser(u, outcome)
  }

  pending(): number {
    return this.held.size
  }

  /**
   * When a group must go regardless of the speaker still talking: its first name-matched fragment is old enough.
   * A bare name does not start that clock -- what follows it does. Otherwise "tinyclaw… how many milligrams"
   * goes out as "tinyclaw" while the question is still being said.
   */
  private namedDeadline(h: Held): number {
    const i = h.fragments.findIndex(f => f.nameMatched)
    if (i < 0) return Infinity
    const asked = h.fragments.slice(i).find(f => !f.nameOnly)
    return asked ? asked.end + NAMED_HOLD_MS : Infinity
  }

  private full(h: Held): boolean {
    if (h.fragments.length >= MAX_GROUP_FRAGMENTS) return true
    if (h.fragments.reduce((n, f) => n + f.text.length + 1, 0) >= MAX_GROUP_CHARS) return true
    return this.deps.now() >= this.namedDeadline(h)
  }

  private schedule(userId: string, h: Held): void {
    if (h.timer !== null) this.deps.clearTimer(h.timer)
    const now = this.deps.now()
    const wait = Math.max(0, Math.min(h.lastEnd + this.gap, this.namedDeadline(h)) - now)
    h.timer = this.deps.setTimer(() => {
      h.timer = null
      // A newer utterance from the same speaker started inside the gap and is still being transcribed:
      // wait for it (add() or poke() reschedules). Bounded: that utterance ends within 60 s and its STT
      // within 10 s, and either path calls back here. Never past the named deadline.
      if (!this.full(h) && this.deps.speakerBusy(userId, h.firstStart, h.lastEnd)) return
      void this.flushNow(userId)
    }, wait)
  }

  private async flushNow(userId: string): Promise<void> {
    const h = this.held.get(userId)
    if (!h) return
    this.held.delete(userId)
    if (h.timer !== null) this.deps.clearTimer(h.timer)
    const frags = [...h.fragments].sort((a, b) => a.start - b.start)
    const nameMatched = frags.some(f => f.nameMatched)
    const until = this.deps.followup(userId)
    const followup = !nameMatched && until !== null && frags[0]!.start <= until
    const each = (o: string) => { for (const f of frags) this.deps.outcome(f.id, o, f.userId) }
    const everything = this.deps.everything?.() === true
    if (!nameMatched && !followup && !everything) return each('not_addressed')
    if (voiceDunkVerdict(this.deps.dunk(), nameMatched) === 'dunked') return each('dunked')
    const now = this.deps.now()
    if (!everything && now - this.lastDeliveryAt < RATE_CAP_MS) return each('rate_capped')
    this.lastDeliveryAt = now
    let ok = false
    try {
      ok = await this.deps.deliver({ userId, user: frags[0]!.user, fragments: frags, addressedBy: nameMatched ? 'name' : followup ? 'followup' : 'none' })
    } catch { ok = false }
    this.deps.outcome(frags[0]!.id, ok ? 'delivered' : 'deliver_failed', userId)
    for (const f of frags.slice(1)) this.deps.outcome(f.id, `merged_into:${frags[0]!.id}`, userId)
  }
}
