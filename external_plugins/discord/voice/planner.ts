/**
 * What happens to a transcribed utterance (plan §2.4): merge, address check, dunk, rate cap, deliver.
 *
 * One planner per voice session (one channel). Pure decision logic over an injected clock, timers and
 * callbacks, so every rule here runs under test without a connection.
 *
 *  - MERGE: fragments from one speaker less than 1.2 s apart become one delivery. A group is held until
 *    1.2 s after its last fragment ended, and longer if that speaker already has a newer utterance in
 *    flight that started inside the gap (it will join the group when its transcript arrives).
 *  - ADDRESSED: any fragment named the bot (voice.names, ≥ 0.85), or the speaker is the person being
 *    answered and the group began inside their follow-up window.
 *  - DUNK: a dunked channel drops it unless allow_mentions is set AND the bot was named (a follow-up is
 *    not a mention).
 *  - RATE CAP: at most one delivery per 3 s per channel; the rest are `rate_capped`.
 *
 * Every fragment gets exactly one outcome: delivered / deliver_failed for a group's first fragment,
 * merged_into:<first id> for the rest, or not_addressed / dunked / rate_capped for each.
 */

import { voiceDunkVerdict, type DunkLike } from './access'

export const MERGE_GAP_MS = 1200
export const RATE_CAP_MS = 3000
export const FOLLOWUP_MS = 30_000

export type Fragment = {
  id: string
  userId: string
  user: string
  start: number
  end: number
  text: string
  nameMatched: boolean
}

export type DeliveryGroup = {
  userId: string
  user: string
  fragments: Fragment[]
  addressedBy: 'name' | 'followup'
}

export type PlannerDeps = {
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  /** True if this speaker has an utterance that started at or after `since` and has no transcript yet. */
  speakerBusy(userId: string, since: number): boolean
  dunk(): DunkLike
  /** The person being answered and until when (Infinity while the answer is still playing). */
  followup(): { userId: string; until: number } | null
  /** Write the delivery record, send the notification. Resolves true if it was handed to Claude. */
  deliver(group: DeliveryGroup): Promise<boolean>
  outcome(id: string, outcome: string): void
}

type Held = { fragments: Fragment[]; lastEnd: number; timer: unknown }

export class DeliveryPlanner {
  private held = new Map<string, Held>()
  private lastDeliveryAt = -Infinity
  private deps: PlannerDeps

  constructor(deps: PlannerDeps) {
    this.deps = deps
  }

  /** A transcript that survived classification (not empty/noise/hallucination). */
  add(f: Fragment): void {
    const h = this.held.get(f.userId)
    if (h && f.start - h.lastEnd < MERGE_GAP_MS) {
      h.fragments.push(f)
      h.lastEnd = Math.max(h.lastEnd, f.end)
      this.schedule(f.userId, h)
      return
    }
    if (h) this.flushNow(f.userId)
    const fresh: Held = { fragments: [f], lastEnd: f.end, timer: null }
    this.held.set(f.userId, fresh)
    this.schedule(f.userId, fresh)
  }

  /** A newer utterance from this speaker ended without a transcript (dropped): re-check a held group. */
  poke(userId: string): void {
    const h = this.held.get(userId)
    if (h) this.schedule(userId, h)
  }

  /** Flush everything now (session ending). */
  flushAll(): Promise<void> {
    return Promise.all([...this.held.keys()].map(u => this.flushNow(u))).then(() => {})
  }

  pending(): number {
    return this.held.size
  }

  private schedule(userId: string, h: Held): void {
    if (h.timer !== null) this.deps.clearTimer(h.timer)
    const wait = Math.max(0, h.lastEnd + MERGE_GAP_MS - this.deps.now())
    h.timer = this.deps.setTimer(() => {
      h.timer = null
      // A newer utterance from the same speaker started inside the gap and is still being transcribed:
      // wait for it (add() or poke() reschedules). Bounded: that utterance ends within 60 s and its STT
      // within 10 s, and either path calls back here.
      if (this.deps.speakerBusy(userId, h.lastEnd) ) return
      void this.flushNow(userId)
    }, wait)
  }

  private async flushNow(userId: string): Promise<void> {
    const h = this.held.get(userId)
    if (!h) return
    this.held.delete(userId)
    if (h.timer !== null) this.deps.clearTimer(h.timer)
    const frags = h.fragments
    const nameMatched = frags.some(f => f.nameMatched)
    const fu = this.deps.followup()
    const followup = !nameMatched && fu !== null && fu.userId === userId && frags[0]!.start <= fu.until
    const each = (o: string) => { for (const f of frags) this.deps.outcome(f.id, o) }
    if (!nameMatched && !followup) return each('not_addressed')
    if (voiceDunkVerdict(this.deps.dunk(), nameMatched) === 'dunked') return each('dunked')
    const now = this.deps.now()
    if (now - this.lastDeliveryAt < RATE_CAP_MS) return each('rate_capped')
    this.lastDeliveryAt = now
    let ok = false
    try {
      ok = await this.deps.deliver({ userId, user: frags[0]!.user, fragments: frags, addressedBy: nameMatched ? 'name' : 'followup' })
    } catch { ok = false }
    this.deps.outcome(frags[0]!.id, ok ? 'delivered' : 'deliver_failed')
    for (const f of frags.slice(1)) this.deps.outcome(f.id, `merged_into:${frags[0]!.id}`)
  }
}
