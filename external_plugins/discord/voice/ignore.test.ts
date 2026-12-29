/** voice_ignore: the assistant deaf to one person, for a while or until it says otherwise, and to nobody else. */
import { test, expect, describe, afterAll } from 'bun:test'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { makeHarness, flush, deferred, A, B, C, BOT, VC, type Harness } from './fakes.test-helper'
import { VoiceRuntime } from './runtime'

const LOUD = Buffer.from([0xfc, 1, 2, 3]), QUIET = Buffer.from([0xfc, 0, 2, 3])
const decoder = () => ({ decode: (p: Buffer) => new Int16Array(960).fill(p[1] === 1 ? 3000 : 1), close: () => {} })
const MIN = 60_000
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

async function joined(env: Record<string, string> = {}): Promise<Harness> {
  const x = makeHarness({ DISCORD_VOICE_DELIVER: 'all', DISCORD_VOICE_IDLE_MINUTES: '0', DISCORD_VOICE_ALONE_MINUTES: '0', ...env }); dirs.push(x.dir)
  x.lib.decoder = decoder
  expect(await x.rt.callTool('voice_join', { channel_id: VC })).toContain('notice posted')
  return x
}
const ignore = (x: Harness, args: Record<string, unknown>) => x.rt.callTool('voice_ignore', args)
/** The mic of `user` sends for `ms`, without ever stopping. */
async function send(x: Harness, user: string, pkt: Buffer, ms: number) {
  for (let t = 0; t < ms; t += 20) { x.lib.conn.packet(user, pkt); await x.clock.advance(20) }
}
async function say(x: Harness, user: string, text: string) {
  x.gem.stt.push(text); await send(x, user, LOUD, 1000); x.lib.conn.silence(user); await flush(); await x.clock.advance(3000)
}
const said = (x: Harness) => x.discord.notifications.filter((n: any) => !n.meta.voice_event).map((n: any) => n.content)
const outcomes = (x: Harness) => x.kinds('outcome').map(o => o.outcome)

describe('voice_ignore', () => {
  test('nothing they say is captured, sent out or delivered; everyone else is heard as before', async () => {
    const x = await joined()
    expect(await ignore(x, { user_id: A, reason: 'television' })).toContain('you no longer hear')
    await send(x, A, LOUD, 2000); x.lib.conn.silence(A); await x.clock.advance(3000)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    expect([x.gem.sttCalls, said(x)]).toEqual([0, []])
    await say(x, B, 'hello there from bob')
    expect(x.lib.conn.subscribeCalls).toEqual([B])
    expect(said(x).join()).toContain('hello there from bob')
    // On record: that somebody spoke and why it went unheard. Not a word of it.
    const u = x.kinds('utterance').find(r => r.user_id === A)!
    expect(u.captured).toBe(false)
    expect(outcomes(x)).toEqual(['dropped:ignored', 'delivered'])
    expect(x.kinds('transcript').length).toBe(1)
  })

  test('in the middle of a sentence: cut off at once, and what is queued or on its way back is dropped', async () => {
    const x = await joined()
    const holds = [deferred(), deferred(), deferred()]
    x.gem.stt.push(async () => { await holds[0]!.promise; return 'tinyclaw this was on its way' })
    await send(x, A, LOUD, 1000); x.lib.conn.silence(A); await flush()          // in flight
    for (const i of [1, 2]) { x.gem.stt.push(async () => { await holds[i]!.promise; return 'bob talking here' }); await send(x, B, LOUD, 1000); x.lib.conn.silence(B); await flush() }
    await send(x, A, LOUD, 1000); x.lib.conn.silence(A); await flush()          // queued behind them
    await send(x, A, LOUD, 500)                                                 // and still talking
    const stream = x.lib.conn.subs.get(A)!
    await ignore(x, { user_id: A })
    expect(stream.destroyed).toBe(true)
    for (const h of holds) h.resolve()
    await flush(); await x.clock.advance(5000)
    expect(x.gem.sttCalls).toBe(3)                                              // the queued one never went out
    expect(said(x).join()).not.toContain('on its way')
    expect(said(x).join()).toContain('bob talking')
    expect(outcomes(x).filter(o => o === 'dropped:ignored').length).toBe(3)
    expect(x.kinds('transcript').filter(r => r.user_id === A).length).toBe(0)
  })

  test('ends by itself after an hour, and somebody who never stopped sending is heard from then on', async () => {
    const x = await joined()
    await send(x, A, QUIET, 500)
    expect(await ignore(x, { user_id: A })).toContain('60 min')
    await send(x, A, LOUD, 500)
    await x.clock.advance(59 * MIN)
    x.lib.conn.packet(A, LOUD); expect(x.lib.conn.subs.get(A)).toBeUndefined()
    await x.clock.advance(MIN + 10_000)                                         // the hour, and one look round
    x.gem.stt.push('is this thing on now'); await send(x, A, LOUD, 1000); await send(x, A, QUIET, 3000)
    expect(said(x).join()).toContain('is this thing on now')
    expect(x.lib.conn.subscribeCalls).toEqual([A, A])
  })

  test('a chosen length is kept to', async () => {
    const x = await joined()
    await ignore(x, { user_id: A, minutes: 5 })
    await x.clock.advance(4.9 * MIN); expect(x.rt.isIgnored(A)).toBe(true)
    await x.clock.advance(0.2 * MIN); expect(x.rt.isIgnored(A)).toBe(false)
    await say(x, A, 'back again already'); expect(said(x).join()).toContain('back again already')
  })

  test('permanent: outlasts weeks and a restart, and ends only when told to, in the middle of what they are saying', async () => {
    const x = await joined()
    expect(await ignore(x, { user_id: A, permanent: true, reason: 'shouting' })).toContain('until you call voice_ignore with on: false')
    const again = new VoiceRuntime({ ...(x.rt as any).deps, now: () => x.clock.now() + 200 * 24 * 60 * MIN })
    expect(again.isIgnored(A)).toBe(true)
    expect(again.status()).toContain('until you undo it: shouting')
    await x.rt.callTool('voice_leave', {}).catch(() => {}); await x.rt.callTool('voice_join', { channel_id: VC })
    await send(x, A, LOUD, 500)
    expect(await ignore(x, { user_id: A, on: false })).toContain('you hear')
    x.gem.stt.push('can anybody hear me'); await send(x, A, LOUD, 1000); await send(x, A, QUIET, 3000)
    expect(said(x).join()).toContain('can anybody hear me')
    expect(new VoiceRuntime({ ...(x.rt as any).deps }).isIgnored(A)).toBe(false)
  })

  test('they cannot interrupt an answer', async () => {
    const x = await joined({ DISCORD_VOICE_BARGE_MS: '400' })
    await x.rt.callTool('voice_speak', { text: 'a long and winding answer', to_user_id: A }); await flush()
    await ignore(x, { user_id: A })
    await send(x, A, LOUD, 2000)
    expect(x.kinds('playback').filter(p => p.interrupted_by === A || p.interrupted_by === 'barge_in').length).toBe(0)
    expect(x.lib.conn.subs.get(A)).toBeUndefined()
  })

  test('joining while ignored: no notice that they are listened to; it comes once they are, before anything of theirs is used', async () => {
    const x = await joined()
    await ignore(x, { user_id: C })
    const before = x.discord.posts.length
    x.discord.present = [A, B, C]; await x.rt.onVoiceStateUpdate(C, null, VC); await flush()
    await send(x, C, LOUD, 500); x.lib.conn.silence(C); await x.clock.advance(3000)
    expect(x.discord.posts.length).toBe(before)
    await ignore(x, { user_id: C, on: false })
    await send(x, C, LOUD, 500); x.lib.conn.silence(C); await x.clock.advance(3000)
    expect(x.discord.posts.slice(before).map(p => p.mentions)).toEqual([[C]])
    expect(x.gem.sttCalls).toBe(0)                                              // what was said before the notice stood there
    await say(x, C, 'now you can hear me'); expect(said(x).join()).toContain('now you can hear me')
  })

  test('voice_status says who, until when and why; the word is nowhere in the channel', async () => {
    const x = await joined(); x.discord.present = [A, B, BOT]
    const before = x.discord.posts.length
    await ignore(x, { user_id: `<@${A}>`, minutes: 90, reason: 'a  television\non his mic' })
    const s = x.rt.status()
    expect(s).toMatch(/ignored by you \(voice_ignore\): .*\(in 90 min\): a television on his mic/)
    expect(s).toMatch(/present: .*\(ignored by you\), /)
    expect(x.discord.posts.length).toBe(before)
    await x.clock.advance(91 * MIN); expect(x.rt.status()).not.toContain('ignored by you')
  })

  test('what makes no sense is refused, and changes nothing', async () => {
    const x = await joined()
    for (const [args, why] of [[{ user_id: 'bob' }, 'must be a Discord user id'], [{}, 'must be a Discord user id'], [{ user_id: BOT }, 'that is you'], [{ user_id: A, minutes: 0 }, 'minutes must be'], [{ user_id: A, minutes: 1e9 }, 'permanent: true'],
      [{ user_id: A, minutes: 'an hour' }, 'minutes must be'], [{ user_id: A, minutes: 5, permanent: true }, 'not both']] as const) await expect(ignore(x, args as any)).rejects.toThrow(why)
    expect(x.rt.isIgnored(A)).toBe(false)
    expect(await ignore(x, { user_id: A, on: false })).toContain('were not ignoring')
  })

  test('an opt-out is theirs: hearing somebody again does not undo it', async () => {
    const x = await joined()
    x.rt.optout(A); await ignore(x, { user_id: A })
    expect(await ignore(x, { user_id: A, on: false })).toContain('opted out themselves')
    await send(x, A, LOUD, 1000); expect(x.lib.conn.subscribeCalls).toEqual([])
  })

  test('a damaged list means nobody is ignored, and listening goes on', async () => {
    const x = await joined()
    await ignore(x, { user_id: A, permanent: true })
    const f = join(x.dir, 'state', 'ignored.json'); expect(existsSync(f)).toBe(true)
    expect(Object.keys(JSON.parse(readFileSync(f, 'utf8')))).toEqual([A])
    writeFileSync(f, '{"x'); const rt = new VoiceRuntime({ ...(x.rt as any).deps })
    expect(rt.isIgnored(A)).toBe(false); expect(x.logs.join('\n')).toContain('nobody is ignored')
    expect(await rt.callTool('voice_join', { channel_id: VC })).toContain('listening: ')
  })
})
