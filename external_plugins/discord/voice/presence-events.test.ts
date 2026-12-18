/** Join/leave events (VoX, 2026-12-18: "so you know when people join and leave voice channels you are in"). */
import { test, expect, describe, afterAll } from 'bun:test'
import { rmSync } from 'fs'
import { makeHarness, flush, A, B, C, VC, BOT, OTHERBOT, type Harness } from './fakes.test-helper'

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
async function joined(env: Record<string, string> = {}): Promise<Harness> {
  const x = makeHarness({ DISCORD_VOICE_ALONE_MINUTES: '0', DISCORD_VOICE_IDLE_MINUTES: '0', ...env }); dirs.push(x.dir)
  x.discord.present = [A]
  await x.rt.callTool('voice_join', { channel_id: VC })
  return x
}
const ELSEWHERE = '900000000000000077'
async function move(x: Harness, u: string, from: string | null, to: string | null) {
  x.discord.present = x.discord.present.filter(p => p !== u).concat(to === VC ? [u] : [])
  await x.rt.onVoiceStateUpdate(u, from, to); await flush()
}
const events = (x: Harness) => x.discord.notifications.filter(n => /^user_/.test(n.meta.voice_event ?? '')).map(n => `${n.meta.voice_event} ${n.meta.event_user}`)

async function say(x: Harness, user: string, packets: number, transcript: string) {
  x.gem.stt.push(transcript as never)
  x.lib.conn.talk(user, packets); x.lib.conn.silence(user)
  await flush()
}

describe('who can hear and be heard', () => {
  test('muted and deafened show in the join result, voice_status and join events', async () => {
    const x = makeHarness(); dirs.push(x.dir)
    x.discord.present = [A, B]; x.discord.audio = { [A]: 'muted' }
    expect(await x.rt.callTool('voice_join', { channel_id: VC })).toContain('present: alice (muted), bob')
    x.discord.audio = { [B]: 'deafened' }
    expect(await x.rt.callTool('voice_status', {})).toContain('present: alice, bob (deafened)')
    await move(x, C, null, VC)
    expect(x.discord.notifications.at(-1)!.content).toContain('here now: alice, bob (deafened), carol')
  })

  test('voice_speak says when nobody it is for can hear it', async () => {
    const x = await joined()
    x.discord.present = [A, B]; x.discord.audio = { [B]: 'deafened' }
    expect(await x.rt.callTool('voice_speak', { text: 'hello', to_user_id: B })).toContain('NOT HEARD by bob: deafened')
    expect(await x.rt.callTool('voice_speak', { text: 'hello', to_user_id: A })).not.toContain('NOT HEARD')
    expect(await x.rt.callTool('voice_speak', { text: 'hello all' })).not.toContain('NOT HEARD')
    x.discord.audio = { [A]: 'deafened', [B]: 'deafened' }
    expect(await x.rt.callTool('voice_speak', { text: 'hello all' })).toContain('NOT HEARD by alice, bob: deafened')
  })

  test('talked over: their next message says how much they heard, once; the one after does not', async () => {
    const x = await joined({ DISCORD_VOICE_DELIVER: 'all', DISCORD_VOICE_BARGE_MS: '400' })
    await say(x, A, 50, 'tinyclaw tell me a story'); await x.clock.advance(2000)
    await x.rt.callTool('voice_speak', { text: 'once upon a time there was a very long story', to_user_id: A }); await flush()
    x.lib.player.startPlaying(); x.lib.player.played = 1500
    await say(x, A, 50, 'never mind'); await x.clock.advance(2000)
    const said = () => x.discord.notifications.filter(n => !n.meta.voice_event)
    expect(said().at(-1)!.content).toBe('never mind')
    expect(said().at(-1)!.meta.cut_you_off).toMatch(/^heard 1\.5 s of your last answer \(about \d+\.\d s\)$/)
    await say(x, A, 50, 'play something'); await x.clock.advance(2000)
    expect(said().at(-1)!.meta.cut_you_off).toBeUndefined()
  })
})

describe('join and leave events', () => {
  test('a join arrives at once, naming them and who is here — and never as a message FROM them', async () => {
    const x = await joined()
    await move(x, C, null, VC)
    const n = x.discord.notifications.find(n => n.meta.voice_event === 'user_joined')!
    expect(n.content).toContain(`carol joined <#${VC}>; here now: alice, carol`)
    expect(n.meta).toMatchObject({ chat_id: VC, voice: '1', event_user: 'carol', event_user_id: C, people_present: '2', user: 'voice', user_id: '' })
  })

  test('a leave (or a move to another channel) is reported after 5 s; the last one says nobody else is here', async () => {
    const x = await joined()
    await move(x, A, VC, ELSEWHERE)
    expect(events(x)).toEqual([])
    await x.clock.advance(5000)
    expect(events(x)).toEqual(['user_left alice'])
    expect(x.discord.notifications.at(-1)!.content).toContain('here now: nobody else')
    expect(x.discord.notifications.at(-1)!.meta.people_present).toBe('0')
  })

  test('a reconnect within 5 s is not news', async () => {
    const x = await joined()
    await move(x, A, VC, null); await x.clock.advance(3000); await move(x, A, null, VC)
    await x.clock.advance(60_000)
    expect(events(x)).toEqual([])
  })

  test('bouncing in and out: a few reports, then at most one a minute, ending on the truth', async () => {
    const x = await joined()
    for (let i = 0; i < 50; i++) { await move(x, B, null, VC); await x.clock.advance(6000); await move(x, B, VC, null); await x.clock.advance(6000) }   // 10 min
    const n = events(x).length
    expect(n).toBeGreaterThanOrEqual(4)
    expect(n).toBeLessThanOrEqual(4 + 11)
    await x.clock.advance(120_000)
    expect(events(x).at(-1)).toBe('user_left bob')
    await x.clock.advance(11 * 60_000)
    await move(x, B, null, VC)                                      // later, it is prompt again
    expect(events(x).at(-1)).toBe('user_joined bob')
  })

  test('not reported: the bot itself, other bots, other channels, a mute toggle, a dunked channel, or when turned off', async () => {
    const x = await joined()
    await move(x, OTHERBOT, null, VC); await move(x, BOT, null, VC)
    await x.rt.onVoiceStateUpdate(B, null, ELSEWHERE); await x.rt.onVoiceStateUpdate(A, VC, VC)
    await x.clock.advance(10_000)
    expect(events(x)).toEqual([])
    x.discord.dunkEntry = { until: null, allow_mentions: true }
    await move(x, C, null, VC)
    expect(events(x)).toEqual([])
    const y = await joined({ DISCORD_VOICE_JOIN_EVENTS: '0' })
    await move(y, C, null, VC)
    expect(events(y)).toEqual([])
    expect(y.discord.posts.at(-1)!.text).toContain(`<@${C}>`)       // their listening notice still posts
  })

  test('works while not listening too, and nothing fires after the bot has left', async () => {
    const x = await joined()
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off' }
    await x.clock.advance(10_001)
    await move(x, C, null, VC)
    expect(events(x)).toEqual(['user_joined carol'])
    await move(x, C, VC, null)
    await x.rt.callTool('voice_leave', {})
    await x.clock.advance(10_000)
    expect(events(x)).toEqual(['user_joined carol'])
  })

  test('the QA log records that it happened, not who', async () => {
    const x = await joined()
    await move(x, C, null, VC)
    const r = x.kinds('session').find(s => s.reason === 'event:user_joined')!
    expect(r).toBeDefined()
    expect(JSON.stringify(r)).not.toContain('carol')
    expect(JSON.stringify(r)).not.toContain(C)
  })
})
