/**
 * Regression tests for the five reviews of feat/voice-channels (security/privacy, session correctness, audio,
 * QA, flag-off). Each test is named after the finding it pins; most are the reviewers' own reproduction
 * scenarios turned into assertions.
 */

import { test, expect, describe, afterAll } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { makeHarness, flush, deferred, A, B, C, VC, GUILD, BOT, type Harness } from './fakes.test-helper'

const dirs: string[] = []
function h(env: Record<string, string> = {}): Harness { const x = makeHarness(env); dirs.push(x.dir); return x }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

async function say(x: Harness, user: string, packets: number, transcript?: string | (() => Promise<string>)) {
  if (transcript !== undefined) x.gem.stt.push(transcript as never)
  x.lib.conn.talk(user, packets)
  x.lib.conn.silence(user)
  await flush()
}
const delivered = (x: Harness) => x.discord.notifications.filter(n => !n.meta.voice_event)
async function joined(env: Record<string, string> = {}): Promise<Harness> {
  const x = h(env)
  await x.rt.callTool('voice_join', { channel_id: VC })
  return x
}

describe('consent', () => {
  test('M1: a SPEAK-ONLY notice is not consent — a later listening session gives that person their own notice first', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off' }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.callTool('voice_leave', {})
    x.discord.access.groups[VC].voice = { enabled: true }
    x.discord.present = [B]
    await x.rt.callTool('voice_join', { channel_id: VC })
    const before = x.discord.posts.length
    x.discord.present = [A, B]
    await x.rt.onVoiceStateUpdate(A, null, VC)
    const late = x.discord.posts.slice(before)
    expect(late.length).toBe(1)
    expect(late[0]!.mentions).toEqual([A])
    expect(late[0]!.text).toContain('is listening here')
  })

  test('M2: opt-out discards a fragment HELD in the planner; nothing of theirs is delivered after', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw my new password is hunter2')
    expect(x.kinds('transcript').length).toBe(1)          // held for the merge gap
    await x.rt.slash(A, 'optout', GUILD)
    await x.clock.advance(5000)
    expect(delivered(x)).toEqual([])
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:optout_midway'])
  })

  test('M2: opting out during a held SECOND fragment does not release the first one', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw listen to this')
    await x.clock.advance(1000)
    x.lib.conn.talk(A, 30)
    await x.clock.advance(3000)
    x.rt.optout(A)
    await x.clock.advance(3000)
    expect(delivered(x)).toEqual([])
  })

  test('M3: speech in STT at leave is NOT delivered after the leave (dropped:left, no transcript)', async () => {
    const x = await joined()
    const hold = deferred()
    await say(x, A, 50, async () => { await hold.promise; return 'tinyclaw are you there' })
    await x.rt.callTool('voice_leave', {})
    hold.resolve()
    await flush(); await x.clock.advance(5000)
    expect(delivered(x)).toEqual([])
    expect(x.kinds('transcript')).toEqual([])
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:left'])
  })

  test('M3: a person MID-SENTENCE at leave is never sent to STT', async () => {
    const x = await joined()
    x.gem.stt.push('tinyclaw wait one more thing')
    x.lib.conn.talk(A, 40)
    await x.rt.callTool('voice_leave', {})
    await flush(); await x.clock.advance(5000)
    expect(x.gem.sttCalls).toBe(0)
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:left'])
    expect((x.rt as any).usage.ms).toBe(0)                    // not even counted against the cap
  })

  test('M3: revocation with speech in flight: left, and the speech is dropped, not delivered', async () => {
    const x = await joined()
    const hold = deferred()
    await say(x, A, 50, async () => { await hold.promise; return 'tinyclaw do the thing' })
    x.discord.access.groups[VC].voice = { enabled: false }
    await x.clock.advance(10_000)
    expect(x.rt.sessions.size).toBe(0)
    hold.resolve()
    await flush(); await x.clock.advance(2000)
    expect(delivered(x)).toEqual([])
  })

  test('M4: qaAudio turned on mid-session records NO audio until a new notice saying so has posted', async () => {
    const x = await joined()
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    x.discord.postGate = deferred()
    await x.clock.advance(10_001)
    await say(x, B, 50, 'just chatting')
    await x.clock.advance(2000)
    const ad = join(x.rt.qa.dir, 'audio')
    expect(existsSync(ad) ? readdirSync(ad) : []).toEqual([])
    x.discord.postGate.resolve()
    await flush()
    expect(x.discord.posts.at(-1)!.text).toContain('Audio is recorded for 7 days')
    await say(x, B, 50, 'chatting again')
    await x.clock.advance(2000)
    expect(readdirSync(ad).length).toBe(1)
  })

  test('M4: a late joiner\'s notice mentions audio when it is on', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.onVoiceStateUpdate(C, null, VC)
    expect(x.discord.posts.at(-1)!.text).toContain('audio is recorded for 7 days')
  })

  test('M4: deliver:"off" mid-session stops listening at the next tick, and says so', async () => {
    const x = await joined()
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off' }
    await x.clock.advance(10_001)
    await say(x, B, 50, 'after the switch')
    await x.clock.advance(2000)
    expect(x.gem.sttCalls).toBe(0)
    expect(x.discord.posts.at(-1)!.text).toContain('it is not listening')
  })

  test('M5: voice.qa:false keeps no transcripts or bystander records, only session/errors; the notice drops "logged"', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, qa: false }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await say(x, B, 50, 'bob says something private, not to the bot')
    await say(x, A, 50, 'tinyclaw hello')
    await x.clock.advance(3000)
    expect(x.qa().map(r => r.kind).filter(k => k !== 'session' && k !== 'error' && k !== 'inbound' && k !== 'turn')).toEqual([])
    expect(x.discord.posts[0]!.text).not.toContain('logged for review')
    expect(delivered(x).length).toBe(1)                    // it still works, it just keeps nothing
  })

  test('M6: moved to another channel by a moderator → leaves and says why', async () => {
    const x = await joined()
    await x.rt.onVoiceStateUpdate(BOT, VC, '900000000000000077')
    expect(x.rt.sessions.size).toBe(0)
    const ev = x.discord.notifications.find(n => n.meta.voice_event === 'left')!
    expect(ev.content).toContain('moved me')
  })

  test('M6: the LIBRARY-side move (joinConfig.channelId rewritten, Disconnected → Ready) is caught too', async () => {
    const x = await joined()
    x.lib.conn.setStatus('disconnected')
    x.lib.conn.ch = '900000000000000077'
    x.lib.conn.setStatus('connecting')
    x.lib.conn.setStatus('ready')
    await flush()
    expect(x.rt.sessions.size).toBe(0)
    expect(x.discord.notifications.find(n => n.meta.voice_event === 'left')!.content).toContain('moved me')
  })

  test('M7: an in_reply_to whose session is gone is REFUSED, never spoken in another server', async () => {
    const x = h()
    const d: any = x.discord
    const VC2 = '900000000000000012', G2 = '900000000000000011'
    d.access.groups[VC2] = { requireMention: true, allowFrom: [], voice: { enabled: true } }
    d.voiceChannel = async (id: string) => id === VC ? { id, guildId: GUILD, name: 'General', kind: 'voice', adapterCreator: {}, missingPerms: [] }
      : id === VC2 ? { id, guildId: G2, name: 'Other', kind: 'voice', adapterCreator: {}, missingPerms: [] } : null
    await x.rt.callTool('voice_join', { channel_id: VC })
    await say(x, A, 50, 'tinyclaw what is my reminder')
    await x.clock.advance(2000)
    const vid = delivered(x)[0]!.meta.message_id!
    await x.rt.callTool('voice_join', { channel_id: VC2 })
    await x.rt.callTool('voice_leave', { guild_id: GUILD })
    const before = x.discord.posts.length
    await expect(x.rt.callTool('voice_speak', { text: 'your reminder is the dog name.', in_reply_to: vid })).rejects.toThrow('not in that voice channel now')
    expect(x.discord.posts.length).toBe(before)
    // ...and the refusal is in the QA log.
    expect(x.kinds('error').some(e => e.component === 'tool' && e.tool === 'voice_speak')).toBe(true)
  })

  test('M8: a song does NOT open a follow-up window: the requester\'s chatter while it plays is not delivered', async () => {
    const x = await joined()
    const wav = join(x.dir, 'media', 'song.wav')
    spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-y', wav])
    await say(x, A, 50, 'tinyclaw play a song')
    await x.clock.advance(2000)
    await x.rt.callTool('voice_play', { path: wav, in_reply_to: delivered(x)[0]!.meta.message_id })
    await flush()
    x.lib.player.startPlaying()
    for (const t of ['did you see the game last night', 'bob pass me the chips', 'anyway what are we doing saturday']) {
      await x.clock.advance(4000); await say(x, A, 50, t); await x.clock.advance(2000)
    }
    expect(delivered(x).length).toBe(1)
  })

  test('M8: "the last addressed speaker" expires (60 s): a later announcement does not open a follow-up window for them', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw hi')
    await x.clock.advance(90_000)
    await x.rt.callTool('voice_speak', { text: 'announcement.' })
    await flush()
    x.lib.player.startPlaying(); x.lib.player.finishPlaying(800)
    await flush()
    await say(x, A, 50, 'so anyway about dinner')
    await x.clock.advance(3000)
    expect(delivered(x).length).toBe(1)
  })

  test('M9: a common-word server nickname is not a name (it would deliver all chatter)', async () => {
    const x = h()
    x.discord.names = { username: 'tinyclaw', displayName: null, guildName: 'ok' }
    x.discord.access.groups[VC].voice = { enabled: true, names: ['ok', 'yeah'] }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await say(x, B, 50, 'yeah ok so the plan for tonight is')
    await x.clock.advance(3000)
    expect(delivered(x)).toEqual([])
    expect(x.gem.sttPrompts[0]).not.toContain('"ok"')
  })

  test('M18: an allowFrom-excluded speaker and someone with no notice each leave an outcome (no silent drops)', async () => {
    const x = h()
    x.discord.access.groups[VC].allowFrom = [A]
    await x.rt.callTool('voice_join', { channel_id: VC })
    x.lib.conn.talk(B, 40); x.lib.conn.silence(B, false)
    await x.clock.advance(1000)
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:excluded'])
    x.discord.access.groups[VC].allowFrom = []
    await x.clock.advance(10_001)                              // the policy refreshes at the tick
    x.discord.failPost = true                                  // C's notice cannot post
    x.lib.conn.talk(C, 40); x.lib.conn.silence(C, false)
    await x.clock.advance(1000)
    expect(x.kinds('outcome').map(o => o.outcome)).toContain('dropped:no_notice')
  })

  test('M18: notices are re-posted BEFORE the 24 h expiry, so a long session never silently stops listening', async () => {
    const x = await joined()
    const before = x.discord.posts.length
    // A's notice is 23 h 40 min old (rather than running 24 h of fake clock): the next tick refreshes it.
    const shown: Map<string, { at: number; qa: boolean; qaAudio: boolean }> = (x.rt as any).noticeShown
    shown.set(`${VC}:${A}`, { at: x.clock.now() - (24 * 3_600_000 - 20 * 60_000), qa: true, qaAudio: false })
    await x.clock.advance(10_001)
    expect(x.discord.posts.slice(before).filter(p => p.mentions.includes(A)).length).toBe(1)
    // ...and if one DID lapse (e.g. the refresh post failed), speaking re-posts it rather than being ignored forever.
    shown.set(`${VC}:${B}`, { at: x.clock.now() - 25 * 3_600_000, qa: true, qaAudio: false })
    x.lib.conn.talk(B, 30); x.lib.conn.silence(B, false)
    await x.clock.advance(1000)
    expect(x.discord.posts.slice(before).filter(p => p.mentions.includes(B)).length).toBe(1)
    expect(x.kinds('outcome').map(o => o.outcome)).toContain('dropped:no_notice')
    await say(x, B, 40, 'tinyclaw hi')
    expect(x.lib.conn.subscribeCalls).toContain(B)
  })

  test('per-user share of the daily cap: one speaker cannot use it all', async () => {
    const x = await joined({ DISCORD_VOICE_DAILY_MINUTES: '1' })    // share: 24 s each
    for (let i = 0; i < 2; i++) { await say(x, A, 600, `blah ${i}`); await x.clock.advance(4000) }   // 12 s each = A's 24 s share
    const subs = x.lib.conn.subscribeCalls.filter(u => u === A).length
    await say(x, A, 600); await x.clock.advance(4000)              // over the share: not even captured
    expect(x.lib.conn.subscribeCalls.filter(u => u === A).length).toBe(subs)
    expect(x.kinds('outcome').map(o => o.outcome)).toContain('dropped:user_cap')
    await say(x, B, 50, 'tinyclaw my turn')
    await x.clock.advance(3000)
    expect(delivered(x).some(d => d.meta.user_id === B)).toBe(true)
  })
})

describe('session races', () => {
  test('leave while the notice is posting: start() fails, no listening, no tick', async () => {
    const x = h()
    x.discord.postGate = deferred()
    const joining = x.rt.callTool('voice_join', { channel_id: VC }).then(r => r, e => `ERR ${(e as Error).message}`)
    await flush()
    const s = [...x.rt.sessions.values()][0]!
    x.lib.conn.setStatus('destroyed')             // the connection drops after Ready, while the notice posts
    await flush()
    x.discord.postGate.resolve()
    expect(await joining).toContain('left while joining')
    expect(s.listening).toBe(false)
    expect((s as any).tick).toBeNull()
  })

  test('a Disconnected during the join does not cancel the retries', async () => {
    const x = h()
    x.lib.readyOnJoin = false
    ;(x.lib as any).waitStatus = (conn: any, statuses: string[], ms: number) => new Promise<boolean>(res => {
      if (statuses.includes(conn.status())) return res(true)
      let done = false
      conn.onStatus((to: string) => { if (!done && statuses.includes(to)) { done = true; res(true) } })
      x.clock.setTimer(() => { if (!done) { done = true; res(statuses.includes(conn.status())) } }, ms)
    })
    let out: string | null = null
    void x.rt.callTool('voice_join', { channel_id: VC }).then(r => { out = r }, e => { out = 'ERR ' + (e as Error).message })
    await flush()
    x.lib.conn.setStatus('connecting')
    x.lib.conn.setStatus('disconnected')
    for (let i = 0; i < 80 && out === null; i++) await x.clock.advance(1000)
    expect(out!).toContain('after 3 attempts')
    expect(x.lib.conns.length).toBe(3)
    expect(x.discord.notifications.some(n => n.meta.voice_event === 'left')).toBe(false)
  })

  test('a connection stuck in signalling is given up on (no session kept forever)', async () => {
    const x = await joined()
    await x.rt.callTool('voice_speak', { text: 'one moment.' })
    await flush()
    x.lib.conn.st = 'signalling'
    await x.clock.advance(70_000 + 10_000)
    expect(x.rt.sessions.size).toBe(0)
  })

  test('voice_stop / voice_leave while voice_speak waits for its first audio: it never plays afterwards', async () => {
    for (const action of ['stop', 'leave'] as const) {
      const x = h()
      const gate = deferred()
      const orig = x.gem.fetch
      ;(x.rt as any).deps.fetch = async (url: string, init: any) => { if (url.includes('/interactions')) await gate.promise; return orig(url, init) }
      await x.rt.callTool('voice_join', { channel_id: VC })
      const speaking = x.rt.callTool('voice_speak', { text: 'hello there.' })
      await flush()
      await x.rt.callTool(action === 'stop' ? 'voice_stop' : 'voice_leave', {})
      gate.resolve()
      expect(await speaking).toContain('not played')
      await flush()
      expect(x.lib.player.plays.length).toBe(0)
    }
  })

  test('stopping a SINGLE-chunk answer aborts its TTS request', async () => {
    const x = h()
    const signals: AbortSignal[] = []
    const orig = x.gem.fetch
    ;(x.rt as any).deps.fetch = async (url: string, init: any) => { if (url.includes('/interactions')) signals.push(init.signal); return orig(url, init) }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.callTool('voice_speak', { text: 'it is four.', to_user_id: A })
    await flush()
    x.lib.player.startPlaying()
    await x.rt.callTool('voice_stop', {})
    expect(signals.length).toBe(1)
    expect(signals[0]!.aborted).toBe(true)
  })

  test('someone who joins while the join notice is posting gets their notice once listening starts', async () => {
    const x = h()
    x.discord.postGate = deferred()
    const joining = x.rt.callTool('voice_join', { channel_id: VC })
    await flush()
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)
    x.discord.postGate.resolve()
    await joining
    await flush()
    expect(x.discord.posts.filter(p => p.mentions.includes(C)).length).toBe(1)
    await say(x, C, 50, 'tinyclaw hello?')
    expect(x.lib.conn.subscribeCalls).toContain(C)
  })

  test('barge-in on music that is still BUFFERING pauses it as soon as it starts', async () => {
    const x = await joined()
    const wav = join(x.dir, 'media', 'song.wav')
    spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-y', wav])
    await say(x, A, 50, 'tinyclaw play a song')
    await x.clock.advance(2000)
    await x.rt.callTool('voice_play', { path: wav, in_reply_to: delivered(x)[0]!.meta.message_id })
    await flush()
    expect(x.lib.player.status()).toBe('buffering')
    x.lib.conn.talk(A, 20)
    expect(x.lib.player.pauses).toBe(0)
    x.lib.player.startPlaying()
    expect(x.lib.player.pauses).toBe(1)
  })

  test('the turn observer runs whenever a session exists, also after two joins finish together', async () => {
    const x = h()
    const presence = join(x.dir, 'presence')
    writeFileSync(presence, '🐾 working…\n')
    const { VoiceRuntime } = await import('./runtime')
    const rt = new VoiceRuntime({ ...(x.rt as any).deps, presenceFile: presence })
    const d: any = x.discord
    const VC2 = '900000000000000012', G2 = '900000000000000011'
    d.access.groups[VC2] = { requireMention: true, allowFrom: [], voice: { enabled: true } }
    d.voiceChannel = async (id: string) => id === VC ? { id, guildId: GUILD, name: 'General', kind: 'voice', adapterCreator: {}, missingPerms: [] }
      : id === VC2 ? { id, guildId: G2, name: 'Other', kind: 'voice', adapterCreator: {}, missingPerms: [] } : null
    // Two joins in flight at once: when each finishes there are TWO sessions (the old "start only when
    // exactly one" rule never started it).
    x.discord.postGate = deferred()
    const j1 = rt.callTool('voice_join', { channel_id: VC }), j2 = rt.callTool('voice_join', { channel_id: VC2 })
    await flush()
    x.discord.postGate.resolve()
    await Promise.all([j1, j2])
    writeFileSync(presence, '🐾 working…\n💤 idle…\n')
    await x.clock.advance(1000)
    expect(rt.qa.readAll().some(r => r.kind === 'turn' && r.event === 'Stop')).toBe(true)
  })
})

describe('audio pipeline (fake player)', () => {
  test('B1: a URL is downloaded only when its turn comes, and a queued item that never plays is skipped — the queue moves on', async () => {
    const x = await joined()
    const fetched: string[] = []
    x.dl.fn = async url => { fetched.push(url); return Buffer.from('not audio at all') }
    await x.rt.callTool('voice_speak', { text: 'first.' })
    await x.rt.callTool('voice_play', { url: 'https://example.com/a.mp3' })
    await x.rt.callTool('voice_speak', { text: 'third.' })
    await flush()
    expect(fetched).toEqual([])                               // not at call time
    x.lib.player.startPlaying(); x.lib.player.finishPlaying(500)
    await flush(); await flush()
    expect(fetched).toEqual(['https://example.com/a.mp3'])    // its turn
    // The fake player never starts it: the watchdog skips it (15 s + the 60 s download allowance for a URL)
    // and plays the third item.
    await x.clock.advance(76_000)
    expect(x.lib.player.plays.length).toBe(3)
    expect(x.kinds('error').some(e => String(e.code).includes('did not start'))).toBe(true)
  })

  test('B1: an item that stops making progress is abandoned after 10 s', async () => {
    const x = await joined()
    await x.rt.callTool('voice_speak', { text: 'one.' })
    await x.rt.callTool('voice_speak', { text: 'two.' })
    await flush()
    x.lib.player.startPlaying()
    x.lib.player.played = 300
    await x.clock.advance(1000)
    await x.clock.advance(11_000)                              // no progress since
    expect(x.lib.player.plays.length).toBe(2)
    expect(x.kinds('playback')[0]!.interrupted_by).toBe('stalled')
  })

  test('a voice_play URL is refused at call time when it is not https', async () => {
    const x = await joined()
    await expect(x.rt.callTool('voice_play', { url: 'http://example.com/a.mp3' })).rejects.toThrow('only https')
  })

  test('the mirror post no longer delays synthesis', async () => {
    const x = await joined()
    x.discord.postGate = deferred()
    const speaking = x.rt.callTool('voice_speak', { text: 'hello.' })
    await flush()
    expect(x.gem.ttsCalls).toBe(1)                            // TTS already requested while the mirror waits
    x.discord.postGate.resolve()
    await speaking
  })
})

describe('QA log and report', () => {
  test('B2: saved reports are pruned with the log and deleted by /voice forget', async () => {
    const x = h()
    const rep = join(x.rt.qa.dir, 'reports'); mkdirSync(rep, { recursive: true })
    const old = join(rep, 'voice-qa-old.txt'), fresh = join(rep, 'voice-qa-new.txt')
    writeFileSync(old, 'alice "my bank pin is 1234"\n'); writeFileSync(fresh, 'alice said a thing\n')
    const t = (x.clock.now() - 40 * 86_400_000) / 1000; utimesSync(old, t, t)
    x.rt.qa.write('session', { channel: VC, reason: 'join' })     // forget's main path, not the no-log one
    x.rt.qa.write('utterance', { channel: VC, id: 'u_a1', user_id: A })   // A has something to forget
    const pr = await x.rt.qa.prune()
    expect(pr.reports).toBe(1)
    expect(existsSync(old)).toBe(false)
    const msg = await x.rt.slash(A, 'forget', GUILD)
    expect(msg).toContain('deleted 1 saved QA report')
    expect(existsSync(fresh)).toBe(false)
  })

  test('M16: /voice forget leaves NO line naming them (transcripts, deliveries, presence lists, notices, interrupted_by)', async () => {
    const x = h()
    await x.rt.callTool('voice_join', { channel_id: VC })
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)
    await say(x, C, 50, 'tinyclaw hello')
    await x.clock.advance(2000)
    const vid = delivered(x)[0]!.meta.message_id!
    await x.rt.callTool('voice_speak', { text: 'First sentence. ' + 'More words here in a second longer part. '.repeat(3), in_reply_to: vid, to_user_id: C })
    await flush(); x.lib.player.startPlaying(); x.lib.conn.talk(C, 20); await flush()
    await x.rt.slash(C, 'forget', GUILD)
    const raw = readFileSync(x.rt.qa.file, 'utf8')
    expect(raw.split('\n').filter(l => l.includes(C))).toEqual([])
    expect(raw).not.toContain('tinyclaw hello')
  })

  test('M16: every record about a person carries user_id and channel', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw hi')
    await say(x, B, 50, 'chatter')
    await x.clock.advance(3000)
    for (const r of x.qa().filter(r => ['utterance', 'transcript', 'outcome', 'delivery'].includes(r.kind))) {
      expect(typeof r.user_id).toBe('string')
      expect(r.channel).toBe(VC)
    }
  })

  test('M11: a text reply that quotes a REAL message is not inferred to answer a voice question', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw what is the player count')
    await x.clock.advance(2000)
    x.rt.noteReply({ tool: 'reply', chatId: VC, text: 'unrelated answer to a text message', voiceReplyTo: null, realReplyTo: '1234567890123456789' })
    const r = x.kinds('response').at(-1)!
    expect(r.linked).toBeNull()
    expect(r.in_reply_to).toBeNull()
    expect(r.reply_to_message).toBe('1234567890123456789')
  })

  test('S14: a tear by ANOTHER writer under a live QaLog does not swallow the next record either', () => {
    const x = h()
    x.rt.qa.write('session', { reason: 'join' })
    writeFileSync(x.rt.qa.file, readFileSync(x.rt.qa.file, 'utf8') + '{"kind":"utterance","ts":"2026-12-18T15:00:0')
    x.rt.qa.write('session', { reason: 'rejoin' })
    expect(x.rt.qa.readAll().map(r => r.reason)).toEqual(['join', 'rejoin'])
  })

  test('S14: a torn last line does not swallow the next record', () => {
    const x = h()
    x.rt.qa.write('utterance', { id: 'x1' })
    writeFileSync(x.rt.qa.file, readFileSync(x.rt.qa.file, 'utf8') + '{"kind":"outc')
    const { QaLog } = require('./qa') as typeof import('./qa')
    const q = new QaLog({ dir: x.rt.qa.dir, days: 30, audioDays: 7 })
    q.write('utterance', { id: 'x2' })
    expect(q.readAll().map(r => r.id)).toEqual(['x1', 'x2'])
  })

  test('S23: a prune that throws does not stop onReady (the rejoin rule still runs)', async () => {
    const x = h()
    ;(x.rt.qa as any).prune = () => { throw new Error('EACCES') }
    await expect(x.rt.onReady()).resolves.toBeUndefined()
    expect(x.logs.some(l => l.includes('prune failed'))).toBe(true)
  })

  test('S1: the text that asked for the join is logged, so the first voice_speak is not "unprompted"', async () => {
    const x = h()
    x.rt.noteInbound('555000000000000001')
    await x.clock.advance(5000)
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.callTool('voice_speak', { text: 'hello everyone.' })
    const { computeFlags } = await import('./report')
    const f = computeFlags(x.qa(), { since: 0, now: x.clock.now() + 1 })
    expect(f.flags.filter(fl => fl.flag === 4)).toEqual([])
  })
})
