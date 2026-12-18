/**
 * deliver: "all" (VoX, 2026-12-18, first real call: "remove the need to mention you. Just ship everything") and the
 * longer silence/merge defaults ("make the silence cutoff longer so that you dont get partial messages as much").
 */
import { test, expect, describe, afterAll } from 'bun:test'
import { rmSync } from 'fs'
import { makeHarness, flush, deferred, A, B, C, VC, type Harness } from './fakes.test-helper'
import { loadVoiceConfig } from './config'
import { parseVoiceSettings } from './access'
import { DeliveryPlanner, type DeliveryGroup } from './planner'
import { computeFlags } from './report'

const dirs: string[] = []
function h(env: Record<string, string> = {}): Harness { const x = makeHarness(env); dirs.push(x.dir); return x }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
async function say(x: Harness, user: string, packets: number, transcript: string) {
  x.gem.stt.push(transcript as never)
  x.lib.conn.talk(user, packets); x.lib.conn.silence(user)
  await flush()
}
const delivered = (x: Harness) => x.discord.notifications.filter(n => !n.meta.voice_event)
const outcomes = (x: Harness) => x.kinds('outcome').map(o => o.outcome)
const cfg = (env: Record<string, string>) => loadVoiceConfig(env, { claudeHome: '/nonexistent/bot/.claude', home: '/nonexistent' })

describe('deliver "all"', () => {
  test('speech nobody addressed to the bot is delivered, marked addressed:"no" with how many people are present', async () => {
    const x = h({ DISCORD_VOICE_DELIVER: 'all' })
    expect(await x.rt.callTool('voice_join', { channel_id: VC })).toContain('listening: everything')
    await say(x, B, 50, 'did you see the game')
    await x.clock.advance(2000)
    expect(delivered(x).map(n => n.content)).toEqual(['did you see the game'])
    expect(delivered(x)[0]!.meta.addressed).toBe('no')
    expect(Number(delivered(x)[0]!.meta.people_present)).toBeGreaterThan(0)
    await say(x, A, 50, 'tinyclaw what time is it')
    await x.clock.advance(2000)
    expect(delivered(x)[1]!.meta.addressed).toBe('name')
  })

  test('two people inside 3 s are both delivered: no rate cap drops speech', async () => {
    const x = h({ DISCORD_VOICE_DELIVER: 'all' })
    await x.rt.callTool('voice_join', { channel_id: VC })
    await say(x, A, 50, 'what should we play tonight')
    await say(x, B, 50, 'anything but that again')
    await x.clock.advance(2000)
    expect(delivered(x).length).toBe(2)
    expect(outcomes(x)).not.toContain('rate_capped')
  })

  test('the notice says all of it is sent, for people present and for a late joiner', async () => {
    const x = h({ DISCORD_VOICE_DELIVER: 'all' })
    await x.rt.callTool('voice_join', { channel_id: VC })
    expect(x.discord.posts[0]!.text).toContain('all of it is sent to')
    expect(x.discord.posts[0]!.text).toContain('whether or not you say its name')
    await x.rt.onVoiceStateUpdate(C, null, VC)
    expect(x.discord.posts.at(-1)!.text).toContain('all of it is sent to')
  })

  test('turned on mid-session: nothing unaddressed is delivered until the new notice has posted', async () => {
    const x = h()
    await x.rt.callTool('voice_join', { channel_id: VC })
    expect(x.discord.posts[0]!.text).not.toContain('all of it is sent to')
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'all' }
    x.discord.postGate = deferred()
    await x.clock.advance(10_001)
    await say(x, B, 50, 'private chatter')
    await x.clock.advance(2000)
    expect(delivered(x)).toEqual([])
    x.discord.postGate.resolve()
    await flush()
    expect(x.discord.posts.at(-1)!.text).toContain('all of it is sent to')
    await say(x, B, 50, 'now it may hear this')
    await x.clock.advance(2000)
    expect(delivered(x).map(n => n.content)).toEqual(['now it may hear this'])
  })

  test('turned back to "addressed" mid-session: applies at once', async () => {
    const x = h({ DISCORD_VOICE_DELIVER: 'all' })
    await x.rt.callTool('voice_join', { channel_id: VC })
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'addressed' }
    await x.clock.advance(10_001)
    await say(x, B, 50, 'just between us')
    await x.clock.advance(2000)
    expect(delivered(x)).toEqual([])
    expect(outcomes(x)).toContain('not_addressed')
  })

  test('someone told only the narrower terms is told again before their chatter is delivered', async () => {
    const x = h()
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.onVoiceStateUpdate(C, null, VC)          // C: told "what's said to it"
    await x.rt.onVoiceStateUpdate(C, VC, null)
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'all' }
    await x.clock.advance(10_001)
    const before = x.discord.posts.length
    await x.rt.onVoiceStateUpdate(C, null, VC)
    expect(x.discord.posts.length).toBe(before + 1)
    expect(x.discord.posts.at(-1)!.text).toContain('all of it is sent to')
  })

  test('opt-out still wins: never sent to STT, never delivered', async () => {
    const x = h({ DISCORD_VOICE_DELIVER: 'all' })
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.slash(B, 'optout', null)
    x.lib.conn.talk(B, 50); x.lib.conn.silence(B)
    await flush(); await x.clock.advance(3000)
    expect(x.gem.sttCalls).toBe(0)
    expect(delivered(x)).toEqual([])
  })

  test('settings: the entry beats the bot-wide default; an unknown value is "addressed", never "all"', () => {
    expect(parseVoiceSettings({ enabled: true }, 'all').deliver).toBe('all')
    expect(parseVoiceSettings({ enabled: true, deliver: 'addressed' }, 'all').deliver).toBe('addressed')
    expect(parseVoiceSettings({ enabled: true, deliver: 'everyone' }, 'all').deliver).toBe('addressed')
    expect(parseVoiceSettings({ enabled: true }).deliver).toBe('addressed')
    expect(cfg({}).deliver).toBe('addressed')
    expect(cfg({ DISCORD_VOICE_DELIVER: 'ALL' }).deliver).toBe('all')
    expect(cfg({ DISCORD_VOICE_DELIVER: 'yes' }).deliver).toBe('addressed')
  })

  test('report: overheard speech with no answer is not "missed"; a named question with none still is', () => {
    const iso = (s: number) => new Date(1_700_000_000_000 + s * 1000).toISOString()
    const d = (id: string, by: string) => ({ kind: 'delivery', ts: iso(0), channel: VC, delivery_id: id, user_id: A, utterance_ids: [], addressed_by: by, meta: { chat_id: VC } })
    const f = computeFlags([d('v-1', 'none'), d('v-2', 'name')] as never, { since: 1_700_000_000_000 - 1000, now: 1_700_000_000_000 + 600_000, ownerId: A })
    const missed = f.flags.filter(x => x.flag === 1).flatMap(x => x.ids)
    expect(missed).toEqual(['v-2'])
  })
})

describe('silence and merge gaps', () => {
  test('defaults 1.5 s / 2.5 s, configurable, and the merge gap is never under the silence cutoff', () => {
    expect([cfg({}).silenceMs, cfg({}).mergeMs]).toEqual([1500, 2500])
    const c = cfg({ DISCORD_VOICE_SILENCE_MS: '3000', DISCORD_VOICE_MERGE_MS: '1000' })
    expect([c.silenceMs, c.mergeMs]).toEqual([3000, 3000])
  })

  test('the cutoff reaches the Discord subscription', async () => {
    const x = h({ DISCORD_VOICE_SILENCE_MS: '1700' })
    await x.rt.callTool('voice_join', { channel_id: VC })
    const seen: number[] = []
    const sub = x.lib.conn.subscribe.bind(x.lib.conn)
    x.lib.conn.subscribe = (u: string, ms: number) => { seen.push(ms); return sub(u, ms) }
    x.lib.conn.talk(A, 5)
    expect(seen).toEqual([1700])
  })

  test('VoX\'s first call replayed: "tinyclaw" … 1.24 s … "tinyclaw" … 1.70 s … the question is ONE message at the defaults, three at 1.2 s', async () => {
    const utts = [[0, 881, 'tinyclaw'], [2121, 8321, 'Tinyclaw'], [10025, 12000, 'How many milligrams are in a gram?']] as const
    const run = async (mergeMs: number) => {
      let now = 0, id = 0
      let timers: Array<{ at: number; fn: () => void; id: number }> = []
      const got: DeliveryGroup[] = []
      const p = new DeliveryPlanner({
        now: () => now, setTimer: (fn, ms) => { timers.push({ at: now + ms, fn, id: ++id }); return id },
        clearTimer: t => { timers = timers.filter(x => x.id !== t) }, mergeMs, everything: () => true,
        // as the session does it: an utterance that began inside the gap and has not been transcribed yet
        speakerBusy: (_u, from, to) => utts.some(([s, e]) => s <= now && e > now && s >= from - mergeMs && s <= to + mergeMs),
        dunk: () => null, followup: () => null,
        deliver: async g => { got.push(g); return true }, outcome: () => {},
      })
      const to = async (t: number) => {
        for (;;) { timers.sort((a, b) => a.at - b.at); const n = timers[0]; if (!n || n.at > t) break; timers.shift(); now = n.at; n.fn(); await Promise.resolve() }
        now = t
      }
      // the real record in ms (the last one's 14 s of open mic cut short)
      for (const [s, e, text] of utts) {
        const named = /claw/i.test(text)
        await to(e); p.add({ id: text + s, userId: 'A', user: 'a', start: s, end: e, text, nameMatched: named, nameOnly: named })
      }
      await to(30_000)
      return got.map(g => g.fragments.length)
    }
    expect(await run(1200)).toEqual([1, 1, 1])
    expect(await run(2500)).toEqual([3])
  })
})
