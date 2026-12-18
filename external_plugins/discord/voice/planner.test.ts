import { test, expect, describe } from 'bun:test'
import { DeliveryPlanner, MERGE_GAP_MS, type Fragment, type DeliveryGroup } from './planner'
import type { DunkLike } from './access'

// A fake clock with manual timers: advance() fires everything due, in order.
function harness(opts: { busy?: (u: string, from: number, to: number) => boolean; dunk?: DunkLike; followup?: { userId: string; until: number } | null; deliverOk?: boolean } = {}) {
  let now = 1_000_000
  let timers: Array<{ at: number; fn: () => void; id: number }> = []
  let tid = 0
  const outcomes: Array<[string, string]> = []
  const deliveries: DeliveryGroup[] = []
  const state = { dunk: opts.dunk ?? null, followup: opts.followup ?? null, busy: opts.busy ?? (() => false) }
  const p = new DeliveryPlanner({
    now: () => now,
    setTimer: (fn, ms) => { const id = ++tid; timers.push({ at: now + ms, fn, id }); return id },
    clearTimer: t => { timers = timers.filter(x => x.id !== t) },
    speakerBusy: (u, from, to) => state.busy(u, from, to),
    dunk: () => state.dunk,
    followup: (u: string) => (state.followup && state.followup.userId === u ? state.followup.until : null),
    deliver: async g => { deliveries.push(g); return opts.deliverOk ?? true },
    outcome: (id, o) => { outcomes.push([id, o]) },
  })
  const advance = async (ms: number) => {
    const until = now + ms
    for (;;) {
      timers.sort((a, b) => a.at - b.at)
      const next = timers[0]
      if (!next || next.at > until) break
      timers.shift()
      now = next.at
      next.fn()
      await Promise.resolve(); await Promise.resolve()
    }
    now = until
    await new Promise(r => setTimeout(r, 0))
  }
  const frag = (id: string, userId: string, start: number, end: number, text: string, nameMatched: boolean): Fragment =>
    ({ id, userId, user: userId.toLowerCase(), start: now + start, end: now + end, text, nameMatched })
  return { p, advance, frag, outcomes, deliveries, state, get now() { return now } }
}

describe('delivery planner', () => {
  test('addressed by name: one delivery after the merge gap, outcome delivered', async () => {
    const h = harness()
    h.p.add(h.frag('u1', 'A', -2000, 0, 'tinyclaw what time is it', true))
    await h.advance(MERGE_GAP_MS - 1)
    expect(h.deliveries.length).toBe(0)
    await h.advance(1)
    expect(h.deliveries.length).toBe(1)
    expect(h.outcomes).toEqual([['u1', 'delivered']])
  })

  test('fragments from one speaker < 1.2 s apart merge: one delivery, merged_into for the rest', async () => {
    const h = harness()
    h.p.add(h.frag('u1', 'A', -1500, 0, 'tinyclaw', true))
    h.p.add(h.frag('u2', 'A', 900, 2500, 'what time is it', false))
    await h.advance(5000)
    expect(h.deliveries.length).toBe(1)
    expect(h.deliveries[0]!.fragments.map(f => f.text)).toEqual(['tinyclaw', 'what time is it'])
    expect(h.outcomes).toEqual([['u1', 'delivered'], ['u2', 'merged_into:u1']])
  })

  test('≥ 1.2 s apart is NOT merged; a different speaker is never merged', async () => {
    const h = harness()
    h.p.add(h.frag('u1', 'A', -1000, 0, 'tinyclaw one', true))
    h.p.add(h.frag('u2', 'A', MERGE_GAP_MS, MERGE_GAP_MS + 500, 'tinyclaw two', true))  // exactly at the gap: separate
    await h.advance(10_000)
    expect(h.outcomes.map(o => o[1])).not.toContain('merged_into:u1')
    const h2 = harness()
    h2.p.add(h2.frag('a1', 'A', -1000, 0, 'tinyclaw', true))
    h2.p.add(h2.frag('b1', 'B', 100, 600, 'tinyclaw', true))
    await h2.advance(3000)
    // Two groups (no cross-speaker merge); both due within 3 s, so the rate cap lets only the first through.
    expect(h2.deliveries.length).toBe(1)
    expect(h2.outcomes).toEqual([['a1', 'delivered'], ['b1', 'rate_capped']])
  })

  test('the group waits while the speaker has a newer utterance in flight inside the gap', async () => {
    let busy = true
    const h = harness({ busy: () => busy })
    h.p.add(h.frag('u1', 'A', -1000, 0, 'tinyclaw', true))
    await h.advance(MERGE_GAP_MS + 500)
    expect(h.deliveries.length).toBe(0)
    busy = false
    // started 1.0 s after u1 ended (inside the gap); the clock has since moved on 1.7 s
    h.p.add(h.frag('u2', 'A', -(MERGE_GAP_MS + 500) + 1000, 100, 'play some music', false))
    await h.advance(MERGE_GAP_MS + 100)
    expect(h.deliveries[0]!.fragments.length).toBe(2)
    // ...and if that utterance was dropped instead, poke() releases the held group.
    const h2 = harness({ busy: () => busy })
    busy = true
    h2.p.add(h2.frag('x1', 'A', -1000, 0, 'tinyclaw', true))
    await h2.advance(MERGE_GAP_MS + 500)
    busy = false
    h2.p.poke('A')
    await h2.advance(10)
    expect(h2.outcomes).toEqual([['x1', 'delivered']])
  })

  test('not addressed: not delivered, each fragment not_addressed', async () => {
    const h = harness()
    h.p.add(h.frag('u1', 'A', -1000, 0, 'the server is down', false))
    await h.advance(3000)
    expect(h.deliveries.length).toBe(0)
    expect(h.outcomes).toEqual([['u1', 'not_addressed']])
  })

  test('follow-up window: the answered person counts as addressed; anyone else does not; it expires', async () => {
    const h = harness()
    h.state.followup = { userId: 'A', until: h.now + 30_000 }
    h.p.add(h.frag('a1', 'A', -1000, 0, 'and tomorrow?', false))
    h.p.add(h.frag('b1', 'B', -1000, 0, 'and me?', false))
    await h.advance(2000)
    expect(h.outcomes).toContainEqual(['a1', 'delivered'])
    expect(h.outcomes).toContainEqual(['b1', 'not_addressed'])
    expect(h.deliveries[0]!.addressedBy).toBe('followup')
    const h2 = harness()
    h2.state.followup = { userId: 'A', until: h2.now - 1 }
    h2.p.add(h2.frag('a2', 'A', 0, 500, 'still there?', false))
    await h2.advance(3000)
    expect(h2.outcomes).toEqual([['a2', 'not_addressed']])
  })

  test('dunk: dropped unless allow_mentions AND named; a follow-up is not a mention', async () => {
    const h = harness({ dunk: { until: null, allow_mentions: true } })
    h.p.add(h.frag('u1', 'A', -1000, 0, 'tinyclaw hi', true))
    await h.advance(2000)
    expect(h.outcomes).toEqual([['u1', 'delivered']])
    const h2 = harness({ dunk: { until: null, allow_mentions: true }, followup: { userId: 'A', until: Infinity } })
    h2.p.add(h2.frag('u2', 'A', -1000, 0, 'and then?', false))
    await h2.advance(2000)
    expect(h2.outcomes).toEqual([['u2', 'dunked']])
    const h3 = harness({ dunk: { until: null } })
    h3.p.add(h3.frag('u3', 'A', -1000, 0, 'tinyclaw hi', true))
    await h3.advance(2000)
    expect(h3.outcomes).toEqual([['u3', 'dunked']])
  })

  test('rate cap: at most one delivery per 3 s per channel', async () => {
    const h = harness()
    h.p.add(h.frag('a1', 'A', -500, 0, 'tinyclaw one', true))       // flushes at +1.2 s: delivered
    h.p.add(h.frag('b1', 'B', 0, 500, 'tinyclaw two', true))        // flushes at +1.7 s: 0.5 s later → capped
    h.p.add(h.frag('c1', 'C', 2500, 3100, 'tinyclaw three', true))  // flushes at +4.3 s: 3.1 s later → delivered
    await h.advance(10_000)
    expect(h.outcomes.map(o => o.join(':'))).toEqual(['a1:delivered', 'b1:rate_capped', 'c1:delivered'])
  })

  test('a failed send is deliver_failed, and every fragment still gets exactly one outcome', async () => {
    const h = harness({ deliverOk: false })
    h.p.add(h.frag('u1', 'A', -500, 0, 'tinyclaw', true))
    h.p.add(h.frag('u2', 'A', 200, 400, 'hello', false))
    await h.advance(3000)
    expect(h.outcomes).toEqual([['u1', 'deliver_failed'], ['u2', 'merged_into:u1']])
  })
})

describe('planner: opt-out, leave, out-of-order STT', () => {
  test('dropUser discards held fragments with the given outcome; nothing of theirs is delivered afterwards', async () => {
    const h = harness()
    h.p.add(h.frag('u1', 'A', -500, 0, 'tinyclaw my password is hunter2', true))
    h.p.add(h.frag('b1', 'B', -500, 0, 'tinyclaw hi', true))
    expect(h.p.dropUser('A', 'dropped:optout_midway')).toBe(1)
    await h.advance(5000)
    expect(h.deliveries.map(d => d.userId)).toEqual(['B'])
    expect(h.outcomes).toContainEqual(['u1', 'dropped:optout_midway'])
  })
  test('dropAll (leave) never flushes to Claude', async () => {
    const h = harness()
    h.p.add(h.frag('u1', 'A', -500, 0, 'tinyclaw one', true))
    h.p.dropAll('dropped:left')
    await h.advance(5000)
    expect(h.deliveries).toEqual([])
    expect(h.outcomes).toEqual([['u1', 'dropped:left']])
  })
  test('an OLDER fragment whose STT finished late merges BEFORE the newer one', async () => {
    const h = harness()
    // newer fragment (start 600, end 2200) arrives first; the older (start -1000, end 0) arrives after.
    h.p.add(h.frag('u2', 'A', 600, 2200, 'what is the weather in boston', false))
    h.p.add(h.frag('u1', 'A', -1000, 0, 'tinyclaw', true))
    await h.advance(5000)
    expect(h.deliveries.length).toBe(1)
    expect(h.deliveries[0]!.fragments.map(f => f.text)).toEqual(['tinyclaw', 'what is the weather in boston'])
    expect(h.outcomes).toEqual([['u1', 'delivered'], ['u2', 'merged_into:u1']])
  })
  test('a held group waits while an OLDER utterance of the same speaker is still in STT', async () => {
    let busy = true
    const h = harness({ busy: () => busy })
    h.p.add(h.frag('u2', 'A', 600, 2200, 'what is the weather in boston', false))
    await h.advance(3000)
    expect(h.outcomes).toEqual([])                 // not flushed alone as not_addressed
    busy = false
    // The older utterance: spoken BEFORE u2 (times relative to the original clock, which has moved on 3 s).
    h.p.add(h.frag('u1', 'A', -4000, -3000, 'tinyclaw', true))
    await h.advance(3000)
    expect(h.deliveries[0]!.fragments.map(f => f.id)).toEqual(['u1', 'u2'])
  })
})
