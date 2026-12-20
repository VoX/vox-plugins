import { test, expect, describe, afterAll } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { makeHarness, flush, deferred, A, B, C, VC, GUILD, OTHERBOT, FAKE_KEY, type Harness } from './fakes.test-helper'
import { loadVoiceConfig } from './config'
import { rejoinDecision } from './runtime'
import { computeFlags } from './report'
import { makeDiscordSide } from './adapter'
import { presenceTurnEvents } from './turns'

const dirs: string[] = []
function h(env: Record<string, string> = {}): Harness { const x = makeHarness(env); dirs.push(x.dir); return x }
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

/** An utterance of `packets` 20 ms frames from `user`, then silence (the stream ends). */
async function say(x: Harness, user: string, packets: number, transcript?: string): Promise<void> {
  if (transcript !== undefined) x.gem.stt.push(transcript)
  x.lib.conn.talk(user, packets)
  x.lib.conn.silence(user)
  await flush()
}

async function joined(env: Record<string, string> = {}): Promise<Harness> {
  const x = h(env)
  const r = await x.rt.callTool('voice_join', { channel_id: VC })
  expect(r).toContain('notice posted')
  return x
}

/** A one-second sound in the harness's media root. */
function song(x: Harness): string {
  const wav = join(x.config.mediaRoots[0]!, 'song.wav')
  if (!existsSync(wav)) spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-y', wav])
  return wav
}

describe('joining', () => {
  test('refusals: not enabled, missing permissions, stage, not a voice channel, unknown', async () => {
    const x = h()
    x.discord.access = { groups: {}, guilds: {} }
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('voice is not enabled')
    x.discord.access = { groups: { [VC]: { requireMention: true, allowFrom: [], voice: { enabled: true } } } }
    x.discord.missingPerms = ['Connect', 'SendMessages']
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('missing permissions in <#' + VC + '>: Connect, SendMessages')
    x.discord.missingPerms = []
    x.discord.kind = 'stage'
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('stage channels')
    x.discord.kind = 'other'
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('not a voice channel')
    await expect(x.rt.callTool('voice_join', { channel_id: '123456789012345678' })).rejects.toThrow('not found')
    expect(x.lib.conns.length).toBe(0)
  })

  test('the full notice names Google, the 30 days, the conversation history and /voice optout', async () => {
    const x = await joined()
    const n = x.discord.posts[0]!.text
    expect(n).toContain('transcribed (by Google)')
    expect(n).toContain('30 days')
    expect(n).toContain('conversation history')
    expect(n).toContain('/voice optout')
    expect(n).not.toContain('Audio is recorded')
    const s = x.kinds('session')[0]!
    expect(s.notice_posted).toBe(true)
    expect(s.present).toEqual([A, B])
  })

  test('qaAudio on: the notice says audio is recorded for 7 days', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    await x.rt.callTool('voice_join', { channel_id: VC })
    expect(x.discord.posts[0]!.text).toContain('Audio is recorded for 7 days')
  })

  test('deliver:"off" (speak only) uses the speaking-only notice and never subscribes', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off' }
    const r = await x.rt.callTool('voice_join', { channel_id: VC })
    expect(r).toContain('listening: off')
    expect(x.discord.posts[0]!.text).toContain('it is not listening')
    x.lib.conn.talk(A, 30)
    expect(x.lib.conn.subscribeCalls).toEqual([])
  })

  test('no key file: joins speak-only (and says why), never listens', async () => {
    const x = h({ DISCORD_VOICE_KEY_FILE: '/nonexistent/key' })
    const r = await x.rt.callTool('voice_join', { channel_id: VC })
    expect(r).toContain('not listening: no Gemini key file')
    expect(x.discord.posts[0]!.text).toContain('not listening')
    x.lib.conn.talk(A, 30)
    expect(x.lib.conn.subscribeCalls).toEqual([])
  })

  test('join failure: retried twice (5 s, 15 s), then a voice_event and an error', async () => {
    const x = h()
    x.lib.readyOnJoin = false
    let out: string | null = null
    void x.rt.callTool('voice_join', { channel_id: VC }).catch(e => { out = (e as Error).message })
    for (let i = 0; i < 40 && out === null; i++) await x.clock.advance(1000)
    expect(out!).toContain('join failed after 3 attempts')
    expect(x.lib.conns.length).toBe(3)
    expect(x.lib.conns.every(c => c.destroyed)).toBe(true)
    expect(x.discord.notifications.some(n => n.meta.voice_event === 'join_failed')).toBe(true)
    expect(x.discord.posts.length).toBe(0)
  })

  test('one connection per guild', async () => {
    const x = await joined()
    expect(await x.rt.callTool('voice_join', { channel_id: VC })).toContain('already in')
  })
})

describe('notice gate (consent)', () => {
  test('NOTHING is subscribed until the notice has posted', async () => {
    const x = h()
    x.discord.postGate = deferred()
    const joining = x.rt.callTool('voice_join', { channel_id: VC })
    await flush()
    // Connected, notice still in flight: people talk.
    expect(x.lib.conn.status()).toBe('ready')
    x.lib.conn.talk(A, 40)
    x.lib.conn.silence(A)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    x.discord.postGate.resolve()
    await joining
    x.lib.conn.talk(B, 5)
    expect(x.lib.conn.subscribeCalls).toEqual([B])
    expect(x.kinds('utterance').length).toBe(0)
  })

  test('REJOIN: people who saw the LAST notice (< 24 h) are still not captured until THIS join\'s notice posts', async () => {
    // Isolates the `listening` ordering from the per-user notice check: A and B already have a fresh
    // notice timestamp from the first session, so only `listening = true` AFTER the post protects them.
    const x = await joined()
    await x.rt.callTool('voice_leave', {})
    x.discord.postGate = deferred()
    const rejoining = x.rt.callTool('voice_join', { channel_id: VC })
    await flush()
    expect(x.lib.conn.status()).toBe('ready')
    x.lib.conn.talk(A, 40)
    x.lib.conn.silence(A)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    x.discord.postGate.resolve()
    await rejoining
    x.lib.conn.talk(A, 5)
    expect(x.lib.conn.subscribeCalls).toEqual([A])
  })

  test('a failed notice post makes the bot leave, and nothing is ever captured', async () => {
    const x = h()
    x.discord.failPost = true
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('could not post the notice')
    expect(x.lib.conn.destroyed).toBe(true)
    x.lib.conn.talk(A, 40)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    expect(x.rt.sessions.size).toBe(0)
    expect(x.kinds('utterance').length).toBe(0)
  })

  test('a late joiner is not subscribed until THEIR notice has posted; it @mentions only them', async () => {
    const x = await joined()
    x.discord.present = [A, B, C]
    x.discord.postGate = deferred()
    const joinNotice = x.rt.onVoiceStateUpdate(C, null, VC)
    await flush()
    x.lib.conn.talk(C, 30)
    x.lib.conn.silence(C)
    expect(x.lib.conn.subscribeCalls).not.toContain(C)
    x.discord.postGate.resolve()
    await joinNotice
    const post = x.discord.posts.at(-1)!
    expect(post.text.startsWith(`<@${C}> heads up`)).toBe(true)
    expect(post.mentions).toEqual([C])
    x.lib.conn.talk(C, 5)
    expect(x.lib.conn.subscribeCalls).toContain(C)
  })

  test('a late joiner whose notice FAILS is never subscribed', async () => {
    const x = await joined()
    x.discord.failPost = true
    await x.rt.onVoiceStateUpdate(C, null, VC)
    x.lib.conn.talk(C, 30)
    expect(x.lib.conn.subscribeCalls).not.toContain(C)
  })
})

describe('listening', () => {
  test('the FIRST packet is captured (subscribe is synchronous in the speaking handler)', async () => {
    const x = await joined()
    x.gem.stt.push('tinyclaw hi')
    x.lib.conn.talk(A, 25)
    x.lib.conn.silence(A)
    await flush()
    const u = x.kinds('utterance')[0]!
    expect(u.duration_ms).toBe(25 * 20)
  })

  test('pre-ready packets (DAVE not ready) are dropped, not written', async () => {
    const x = await joined()
    x.lib.conn.rr = false
    x.lib.conn.talk(A, 7)
    x.lib.conn.rr = true
    x.lib.conn.talk(A, 30)
    x.lib.conn.silence(A)
    await flush()
    const u = x.kinds('utterance')[0]!
    expect(u.pre_ready_dropped).toBe(7)
    expect(u.duration_ms).toBe(30 * 20)
  })

  test('bots are never subscribed or transcribed', async () => {
    const x = await joined()
    x.lib.conn.talk(OTHERBOT, 40)
    expect(x.lib.conn.subscribeCalls).not.toContain(OTHERBOT)
    expect(x.gem.sttCalls).toBe(0)
  })

  test('the STT name hint lists EVERY configured voice.names entry AND the bot\'s username/display name (not its nickname); so does the matcher', async () => {
    const x = h()
    x.discord.names = { username: 'testclaw', displayName: 'Test Claw', guildName: 'clawsy' }
    x.discord.access.groups[VC].voice = { enabled: true, names: ['tinyclaw', 'tiny claw', 'the dragon'] }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await say(x, A, 50, 'testclaw what time is it')
    await x.clock.advance(2000)
    const prompt: string = x.gem.sttPrompts[0]!
    for (const n of ['tinyclaw', 'tiny claw', 'the dragon', 'testclaw', 'test claw']) expect(prompt).toContain(`"${n}"`)
    // The SERVER NICKNAME is not a name: anyone who can rename the bot could otherwise make chatter "addressed".
    expect(prompt).not.toContain('clawsy')
    // The bot's own username addresses it even though voice.names did not list it.
    expect(x.kinds('outcome')[0]!.outcome).toBe('delivered')
  })

  test('the STT hint names who is here first, then others known in the server; never someone who opted out, nor a bare id', async () => {
    const x = h()
    x.discord.people = [{ id: A, names: ['alice', 'Ali C'] }, { id: '900', names: ['celuhark'] }, { id: C, names: ['carol'] }, { id: '901', names: ['barronn85'] }]
    x.rt.optout(C)
    x.discord.present = [A, B, '777']
    x.discord.bots.set('777', false)
    await x.rt.callTool('voice_join', { channel_id: VC })
    expect(x.discord.primed).toEqual([GUILD])
    await say(x, A, 50, 'tinyclaw did celuhark show up')
    await x.clock.advance(2000)
    const p: string = x.gem.sttPrompts[0]!
    expect(p).toContain('People they may mention: "alice", "Ali C", "bob", "barronn85", "celuhark" (')
    expect(p).not.toContain('carol')
    expect(p).not.toContain('777')
  })

  test('allowFrom excludes other speakers', async () => {
    const x = h()
    x.discord.access.groups[VC].allowFrom = [A]
    await x.rt.callTool('voice_join', { channel_id: VC })
    x.lib.conn.talk(B, 40)
    expect(x.lib.conn.subscribeCalls).toEqual([])
  })

  test('addressed by name → delivered to Claude with voice:"1" and a v- id; chatter → not_addressed, not delivered', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw what time is it')
    await say(x, B, 50, 'did you see the game')
    await x.clock.advance(2000)
    const delivered = x.discord.notifications.filter(n => !n.meta.voice_event)
    expect(delivered.length).toBe(1)
    expect(delivered[0]!.content).toBe('tinyclaw what time is it')
    expect(delivered[0]!.meta.voice).toBe('1')
    expect(delivered[0]!.meta.chat_id).toBe(VC)
    expect(delivered[0]!.meta.user_id).toBe(A)
    expect(delivered[0]!.meta.message_id).toMatch(new RegExp(`^v-${VC}-[0-9a-f]+-\\d+$`))
    const outs = x.kinds('outcome').map(o => o.outcome)
    expect(outs.sort()).toEqual(['delivered', 'not_addressed'])
  })

  test('the delivery record is written BEFORE the notification is sent', async () => {
    const x = await joined()
    let seenAtSend: unknown[] = []
    x.discord.onNotify = (_c, meta) => { seenAtSend = x.kinds('delivery').map(d => d.delivery_id).filter(id => id === meta.message_id) }
    await say(x, A, 50, 'tinyclaw ping')
    await x.clock.advance(2000)
    expect(seenAtSend.length).toBe(1)
    const d = x.kinds('delivery')[0]!
    expect(d.quota_alarm).toBe(false)
    expect(d.logged_out).toBe(false)
    expect('turn_running' in d).toBe(true)
  })

  test('short (< 0.4 s) is dropped before STT; exactly one utterance + one outcome per closed utterance', async () => {
    const x = await joined()
    await say(x, A, 10)                              // 200 ms
    await say(x, A, 50, '')                          // empty transcript → noise
    await say(x, B, 50, 'Thank you.')                // hallucination
    await say(x, A, 50, 'tinyclaw one')
    await x.clock.advance(1000)
    await say(x, A, 40, 'and two')                   // merged if within 1.2 s… this one is 1 s later
    await x.clock.advance(5000)
    const utts = x.kinds('utterance'), outs = x.kinds('outcome'), trs = x.kinds('transcript')
    expect(utts.length).toBe(5)
    for (const u of utts) expect(outs.filter(o => o.id === u.id).length).toBe(1)
    expect(outs.find(o => o.id === utts[0]!.id)!.outcome).toBe('dropped:short')
    expect(trs.find(t => t.id === utts[0]!.id)).toBeUndefined()    // no STT for a short one
    expect(x.gem.sttCalls).toBe(4)
    expect(outs.map(o => o.outcome)).toContain('dropped:noise')
    expect(outs.map(o => o.outcome)).toContain('dropped:hallucination')
    expect(computeFlags(x.qa(), { since: 0, now: x.clock.now() + 1 }).invariant).toEqual([])
  })

  test('the daily cap pauses listening: no subscription, dropped:cap recorded, one voice_event', async () => {
    const x = await joined({ DISCORD_VOICE_DAILY_MINUTES: '0' })
    x.lib.conn.talk(A, 40)
    x.lib.conn.silence(A)
    await x.clock.advance(1000)
    x.lib.conn.talk(B, 40)
    x.lib.conn.silence(B)
    await x.clock.advance(1000)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:cap', 'dropped:cap'])
    expect(x.discord.notifications.filter(n => n.meta.voice_event === 'daily_cap').length).toBe(1)
    expect(x.gem.sttCalls).toBe(0)
  })

  test('dunked channel: named speech dropped as dunked unless allow_mentions', async () => {
    const x = await joined()
    x.discord.dunkEntry = { until: null }
    await say(x, A, 50, 'tinyclaw hello')
    await x.clock.advance(2000)
    expect(x.kinds('outcome')[0]!.outcome).toBe('dunked')
    x.discord.dunkEntry = { until: null, allow_mentions: true }
    await x.clock.advance(3000)
    await say(x, A, 50, 'tinyclaw hello again')
    await x.clock.advance(2000)
    expect(x.kinds('outcome')[1]!.outcome).toBe('delivered')
  })

  test('a transcriber: it gets the word list, its short answers are believed, and when it is down the other model hears the sentence', async () => {
    const list = join(h().dir, 'words.txt'); writeFileSync(list, 'kaiju\nforce push # git\n')
    const x = await joined({ DISCORD_VOICE_STT_MODEL: 'gemini-transcribe-1', DISCORD_VOICE_VOCAB_FILE: list, DISCORD_VOICE_DELIVER: 'all' })
    x.gem.stt.push('tinyclaw is the kaiju out'); await say(x, A, 50); await x.clock.advance(2600)
    expect(x.gem.sttWords[0]!.slice(0, 1)).toEqual(['tinyclaw']); expect(x.gem.sttWords[0]!.slice(-2)).toEqual(['kaiju', 'force push'])
    expect(x.kinds('transcript')[0]).toMatchObject({ text: 'tinyclaw is the kaiju out', stt_model: 'gemini-transcribe-1' })
    x.gem.stt.push('thanks'); await say(x, A, 30); await x.clock.advance(2600)
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['delivered', 'delivered'])
    x.gem.stt.push(() => Promise.reject(new Error('upstream 503')), 'are you there'); await say(x, A, 30); await x.clock.advance(2600)
    expect(x.kinds('transcript')[2]).toMatchObject({ text: 'are you there', stt_model: 'gemini-3.5-flash-lite' }); expect(x.gem.sttPrompts.at(-1)).toContain('"kaiju"')
    expect(x.kinds('error').some(e => String(e.message ?? e.msg ?? JSON.stringify(e)).includes('heard by gemini-3.5-flash-lite instead'))).toBe(true)
    expect(x.discord.notifications.filter(n => n.meta.voice_event === 'stt_failing').length).toBe(0)
    // what the second model made up is not believed on the first one's word
    x.gem.stt.push(() => Promise.reject(new Error('upstream 503')), 'thanks for watching'); x.gem.stt.push(); await say(x, A, 30); await x.clock.advance(2600)
    expect(x.kinds('outcome').at(-1)!.outcome).toBe('dropped:hallucination')
    // now and then is not "in a row"
    for (let k = 0; k < 6; k++) { x.gem.stt.push(() => Promise.reject(new Error('upstream 503')), `one ${k}`); await say(x, A, 30); await x.clock.advance(2600); x.gem.stt.push(`two ${k}`); await say(x, A, 30); await x.clock.advance(2600) }
    expect(x.discord.notifications.filter(n => n.meta.voice_event === 'stt_second_choice').length).toBe(0)
    // it stays down: said once, not at every sentence
    for (let k = 0; k < 6; k++) { x.gem.stt.push(() => Promise.reject(new Error('upstream 503 ' + 'x'.repeat(500))), `sentence ${k}`); await say(x, A, 30); await x.clock.advance(2600) }
    const told = x.discord.notifications.filter(n => n.meta.voice_event === 'stt_second_choice'); expect(told.length).toBe(1)
    expect(String(x.kinds('error').at(-1)!.message ?? JSON.stringify(x.kinds('error').at(-1)))).toContain('heard by gemini-3.5-flash-lite instead')
  })

  test('someone who opts out, or a bot that is sent away, while the first transcriber is failing: the clip is not sent again', async () => {
    for (const end of ['optout', 'leave', 'excluded'] as const) {
      const x = await joined({ DISCORD_VOICE_STT_MODEL: 'gemini-transcribe-1', DISCORD_VOICE_DELIVER: 'all' })
      x.gem.stt.push(async () => { if (end === 'optout') x.rt.optout(A); else if (end === 'leave') await x.rt.callTool('voice_leave', {}); else x.rt.sessions.get(GUILD)!.policy.allowFrom = [B]; throw new Error('upstream 503') }, 'SENT AGAIN')
      await say(x, A, 30); await x.clock.advance(2600)
      expect([end, x.gem.sttCalls]).toEqual([end, 1]); expect(x.kinds('outcome').at(-1)!.outcome).toBe({ optout: 'dropped:optout_midway', leave: 'dropped:left', excluded: 'dropped:excluded' }[end]); expect(x.kinds('transcript').length).toBe(0)
    }
  })

  test('who wrote it decides whether a short answer is believed: "thanks" from the second model is not', async () => {
    const x = await joined({ DISCORD_VOICE_STT_MODEL: 'gemini-transcribe-1', DISCORD_VOICE_DELIVER: 'all' })
    x.gem.stt.push(() => Promise.reject(new Error('upstream 503')), 'thanks'); await say(x, A, 30); await x.clock.advance(2600)
    expect(x.kinds('outcome').at(-1)!.outcome).toBe('dropped:hallucination')
  })

  test('someone who opted out is not named to the transcriber, though the word list names them', async () => {
    const list = join(h().dir, 'names.txt'); const x = await joined({ DISCORD_VOICE_STT_MODEL: 'gemini-transcribe-1', DISCORD_VOICE_DELIVER: 'all', DISCORD_VOICE_VOCAB_FILE: list })
    const who = x.discord.username(B); writeFileSync(list, `${who}\nkaiju\n`)
    x.gem.stt.push('one'); await say(x, A, 30); await x.clock.advance(2600); expect(x.gem.sttWords.at(-1)).toContain(who)
    x.rt.optout(B); x.gem.stt.push('two'); await say(x, A, 30); await x.clock.advance(2600)
    expect(x.gem.sttWords.at(-1)!.map(w => w.toLowerCase())).not.toContain(who.toLowerCase()); expect(x.gem.sttWords.at(-1)).toContain('kaiju')
  })

  test('someone taken off the list of speakers while their words are being transcribed is not heard', async () => {
    const x = await joined({ DISCORD_VOICE_DELIVER: 'all' }); x.discord.access.groups[VC].allowFrom = [A, B]
    const d = deferred(); x.gem.stt.push(() => d.promise.then(() => 'still me')); await say(x, A, 30); await x.clock.advance(1600)
    x.discord.access.groups[VC].allowFrom = [B]; await x.clock.advance(10_000); d.resolve(); await flush(); await x.clock.advance(2600)   // (the rules are read again every 10 s)
    expect(x.kinds('outcome').at(-1)!.outcome).toBe('dropped:excluded'); expect(x.kinds('delivery').length).toBe(0)
  })

  test('a word list that was named but is not there is reported', async () => {
    const x = await joined({ DISCORD_VOICE_VOCAB_FILE: '/nowhere/words.txt' }); x.gem.stt.push('tinyclaw hi'); await say(x, A, 30); await x.clock.advance(2600)
    expect(x.kinds('error').filter(e => JSON.stringify(e).includes('/nowhere/words.txt')).length).toBe(1)
  })

  test('a whisper that cannot be made is written instead, where the chat does not carry the words already', async () => {
    for (const mirror of [true, false]) {
      const x = h(); x.discord.access.groups[VC].voice.mirror = mirror; await x.rt.callTool('voice_join', { channel_id: VC })
      x.gem.ttsFail = b => b.input[0].content[0].annotations[0].style === 'whispering'; const before = x.discord.posts.length
      await x.rt.callTool('voice_speak', { text: 'stuck. <whispers> I think they like it.' }); await x.clock.advance(3000)
      const said = x.discord.posts.slice(before).map(p => p.text)
      expect([mirror, said]).toEqual([mirror, [mirror ? '🔊 stuck. I think they like it.' : '🔊 I think they like it.']])
    }
  })

  test('the whisper is asked for while the line before it is still coming in; the next piece in the SAME style waits its turn', async () => {
    const x = await joined(), d = deferred(); x.gem.ttsHold = d.promise; const n = x.gem.ttsBodies.length
    await x.rt.callTool('voice_speak', { text: 'no. <whispers> they can hear you.' }); await flush(); expect(x.gem.ttsBodies.length - n).toBe(2)
    d.resolve(); await x.clock.advance(3000)
    const e = deferred(); x.gem.ttsHold = e.promise; const k = x.gem.ttsBodies.length
    await x.rt.callTool('voice_speak', { text: 'a long line about nothing much. '.repeat(40).trim() }); await flush(); expect(x.gem.ttsBodies.length - k).toBe(1)
    e.resolve(); await x.clock.advance(3000); expect(x.gem.ttsBodies.length - k).toBeGreaterThan(1)
  })

  test('a whisper after plain speech is two requests, the second in a whispering style', async () => {
    const x = await joined(); await x.rt.callTool('voice_speak', { text: 'the trucks are stuck. <whispers> I think they like it.' }); await x.clock.advance(3000)
    const sent = x.gem.ttsBodies.slice(-2).map((b: any) => [b.input[0].content[0].text, b.input[0].content[0].annotations[0].style])
    expect(sent[0]![0]).toBe('the trucks are stuck.'); expect(sent[0]![1]).not.toContain('whisper'); expect(sent[1]![0]).toBe('<whispers> I think they like it.'); expect(sent[1]![1]).toBe('whispering')
  })

  test('STT errors: dropped:stt_error, and a voice_event after 3 in a row', async () => {
    const x = await joined()
    for (let i = 0; i < 3; i++) {
      x.gem.stt.push(() => Promise.reject(new Error('upstream 503')))
      await say(x, A, 30)
      await x.clock.advance(1500)
    }
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:stt_error', 'dropped:stt_error', 'dropped:stt_error'])
    expect(x.discord.notifications.filter(n => n.meta.voice_event === 'stt_failing').length).toBe(1)
    // The fake key never reaches a URL, a QA record or a log line.
    expect(x.gem.urls.some(u => u.includes(FAKE_KEY))).toBe(false)
    expect(readFileSync(x.rt.qa.file, 'utf8')).not.toContain(FAKE_KEY)
    expect(x.logs.join('\n')).not.toContain(FAKE_KEY)
  })
})

describe('opt-out', () => {
  test('an opted-out speaker is never subscribed and never sent to STT: only an optout record (no words)', async () => {
    const x = await joined()
    await x.rt.slash(A, 'optout', GUILD)
    x.lib.conn.talk(A, 40)
    x.lib.conn.silence(A)
    await x.clock.advance(1000)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    expect(x.gem.sttCalls).toBe(0)
    const oo = x.kinds('optout')
    expect(oo.length).toBe(1)
    expect(Object.keys(oo[0]!).sort()).toEqual(['channel', 'duration_ms', 'kind', 'start', 'ts', 'user_id'])
    expect(x.kinds('utterance').length).toBe(0)
  })

  test('mid-utterance opt-out destroys the open stream at once; the utterance never reaches STT', async () => {
    const x = await joined()
    x.lib.conn.talk(A, 30)
    const stream = x.lib.conn.subs.get(A)!
    x.rt.optout(A)
    expect(stream.destroyed).toBe(true)
    await flush()
    expect(x.gem.sttCalls).toBe(0)
    expect(x.kinds('outcome').map(o => o.outcome)).toEqual(['dropped:optout_midway'])
    expect(x.kinds('transcript').length).toBe(0)
  })

  test('queued STT for them is dropped; an in-flight result that returns later is ignored (no transcript)', async () => {
    const x = await joined()
    // Fill the 3 STT slots with held calls (B), so A's utterances queue behind them.
    const holds = [deferred(), deferred(), deferred(), deferred()]
    const holdText = (i: number) => async () => { await holds[i]!.promise; return i === 3 ? 'tinyclaw secret plans' : 'bob talking' }
    x.gem.stt.push(holdText(3))                       // A's first: in flight
    await say(x, A, 30)
    x.gem.stt.push(holdText(0), holdText(1))
    await say(x, B, 30); await say(x, B, 30)          // slots full now
    await say(x, A, 30)                               // A's second: QUEUED
    expect(x.gem.sttCalls).toBe(3)
    x.rt.optout(A)
    for (const d of holds) d.resolve()
    await flush(); await x.clock.advance(3000)
    expect(x.gem.sttCalls).toBe(3)                    // the queued one never called STT
    const aIds = x.kinds('utterance').filter(u => u.user_id === A).map(u => u.id)
    for (const id of aIds) expect(x.kinds('outcome').find(o => o.id === id)!.outcome).toBe('dropped:optout_midway')
    expect(x.kinds('transcript').filter(t => aIds.includes(t.id))).toEqual([])
    expect(readFileSync(x.rt.qa.file, 'utf8')).not.toContain('secret plans')
  })

  test('/voice forget removes exactly that user\'s records; optin; status; opt-out persists across a restart', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw hi')
    await say(x, B, 50, 'unrelated')
    await x.clock.advance(3000)
    const before = x.qa().length
    const aRecords = x.qa().filter(r => r.user_id === A || x.kinds('utterance').some(u => u.user_id === A && u.id === r.id) || (r.kind === 'delivery'))
    const msg = await x.rt.slash(A, 'forget', GUILD)
    expect(msg).toContain(`deleted ${aRecords.length} QA records`)
    expect(msg).toContain('Claude session history')
    // ...plus one count-only tombstone saying a forget happened (and nothing about whose).
    expect(x.qa().length).toBe(before - aRecords.length + 1)
    expect(x.kinds('forget')).toEqual([expect.objectContaining({ records: aRecords.length })])
    expect(JSON.stringify(x.kinds('forget'))).not.toContain(A)
    expect(x.qa().some(r => r.user_id === B)).toBe(true)
    expect(await x.rt.slash(A, 'optin', GUILD)).toContain("weren't opted out")
    await x.rt.slash(B, 'optout', GUILD)
    expect(await x.rt.slash(B, 'status', GUILD)).toContain('OPTED OUT')
    // Opt-outs live in the voice STATE dir, not the QA dir: deleting transcripts never deletes who opted out.
    expect(existsSync(join(x.config.qaDir, 'optouts.json'))).toBe(false)
    expect(JSON.parse(readFileSync((x.rt as any).optoutFile, 'utf8'))).toEqual([B])
  })
})

describe('speaking, linking, barge-in', () => {
  test('what it says is encoded at DISCORD_VOICE_TTS_VOLUME and _SPEED', async () => {
    const d = mkdtempSync(join(tmpdir(), 'voice-vol-')); dirs.push(d)
    const sh = join(d, 'ffmpeg.sh'), log = join(d, 'args')
    writeFileSync(sh, `#!/bin/sh\necho "$@" >> '${log}'\nexec ffmpeg "$@"\n`, { mode: 0o700 })
    const x = await joined({ DISCORD_VOICE_TTS_VOLUME: '0.5', DISCORD_VOICE_TTS_SPEED: '1.25', DISCORD_VOICE_FFMPEG: sh })
    await x.rt.callTool('voice_speak', { text: 'four pm.' })
    for (let i = 0; i < 100 && !existsSync(log); i++) await new Promise(r => setTimeout(r, 20))
    expect(readFileSync(log, 'utf8')).toContain('volume=0.50,atempo=1.25')
  })

  test('voice_speak: mirrored, linked explicitly via in_reply_to, playback recorded, follow-up window opens', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw what time is it')
    await x.clock.advance(2000)
    const vid = x.discord.notifications[0]!.meta.message_id!
    const r = await x.rt.callTool('voice_speak', { text: 'four pm.', in_reply_to: vid, to_user_id: A })
    expect(r).toContain('queued 1 chunk')
    expect(r).toContain('mirrored')
    expect(x.discord.posts.at(-1)!.text).toBe('🔊 four pm.')
    // The default style from config goes in annotations; the transcript is sent as written.
    expect(x.gem.ttsBodies[0].input[0].content[0]).toEqual({ type: 'text', text: 'four pm.', annotations: [{ type: 'speech_metadata', style: 'dry deadpan, a little weary, quick' }] })
    await flush()
    x.lib.player.startPlaying()
    x.lib.player.finishPlaying(1200)
    await flush()
    const resp = x.kinds('response')[0]!
    expect(resp.linked).toBe('explicit')
    expect(resp.in_reply_to).toBe(vid)
    const pb = x.kinds('playback')[0]!
    expect(pb.played_ms).toBe(1200)
    expect(pb.interrupted_by).toBeNull()
    // Follow-up: A, without the name, inside 30 s → delivered. B → not. (Past the 3 s rate cap first.)
    await x.clock.advance(3000)
    await say(x, A, 50, 'and tomorrow?')
    await say(x, B, 50, 'and me?')
    await x.clock.advance(4000)
    expect(x.kinds('outcome').slice(-2).map(o => o.outcome).sort()).toEqual(['delivered', 'not_addressed'])
  })

  test('a reply into the voice channel without reply_to is linked INFERRED to the oldest unanswered delivery', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw one')
    await x.clock.advance(3500)
    await say(x, B, 50, 'tinyclaw two')
    await x.clock.advance(3500)
    const [d1] = x.discord.notifications.map(n => n.meta.message_id)
    x.rt.noteReply({ tool: 'reply', chatId: VC, text: 'answer', voiceReplyTo: null })
    const r = x.kinds('response')[0]!
    expect(r.linked).toBe('inferred')
    expect(r.in_reply_to).toBe(d1)
  })

  test('tags reach TTS verbatim, the mirror shows the words without them; a paragraph of style is refused', async () => {
    const x = await joined()
    await x.rt.callTool('voice_speak', { text: '<sigh> it is FOUR. <short pause> go to bed.', style: 'flat, tired' })
    expect(x.gem.ttsBodies[0].input[0].content[0].text).toBe('<sigh> it is FOUR. <short pause> go to bed.')
    expect(x.gem.ttsBodies[0].input[0].content[0].annotations).toEqual([{ type: 'speech_metadata', style: 'flat, tired' }])
    expect(x.discord.posts.at(-1)!.text).toBe('🔊 it is FOUR. go to bed.')
    await expect(x.rt.callTool('voice_speak', { text: 'hi', style: 'x'.repeat(200) })).rejects.toThrow('ONE short phrase')
  })

  test('TTS failure: the text is posted instead and the error returned', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, mirror: false }
    await x.rt.callTool('voice_join', { channel_id: VC })
    x.gem.ttsFail = true
    await expect(x.rt.callTool('voice_speak', { text: 'hello there' })).rejects.toThrow('posted the text in the channel instead')
    expect(x.discord.posts.at(-1)!.text).toBe('hello there')
  })

  test('barge-in: only the person being answered, after 0.4 s at DISCORD_VOICE_BARGE_MS=400, stops TTS and drops its remaining chunks', async () => {
    const x = await joined({ DISCORD_VOICE_BARGE_MS: '400' })
    const long = 'First sentence is here. ' + 'Then a lot more words follow in this second part of the answer, which is long. '.repeat(4)
    await x.rt.callTool('voice_speak', { text: long, to_user_id: A })
    await flush()
    x.lib.player.startPlaying()
    x.lib.conn.talk(B, 30)                       // someone else: no effect
    expect(x.lib.player.stops).toBe(0)
    x.lib.conn.talk(A, 19)                       // 0.38 s: not yet
    expect(x.lib.player.stops).toBe(0)
    x.lib.conn.packet(A)                         // 0.40 s
    expect(x.lib.player.stops).toBe(1)
    await flush()
    const pb = x.kinds('playback')[0]!
    expect(pb.interrupted_by).toBe(A)
    expect(x.rt.status()).toContain('saying: (nothing); playing')
  })

  test('talked over: it keeps talking until they have spoken over it for 4 s; a pause over a second starts that again', async () => {
    const x = await joined()
    await x.rt.callTool('voice_speak', { text: 'a first answer.', to_user_id: A })
    await flush()
    x.lib.conn.talk(A, 250)                      // 5 s of them before it is audible: does not count
    x.lib.player.startPlaying()
    x.lib.conn.talk(A, 150)                      // 3 s
    await x.clock.advance(1200)                  // they stop, over a second
    x.lib.conn.talk(A, 150)                      // another 3 s: counts from zero
    expect(x.lib.player.stops).toBe(0)
    await x.clock.advance(800)                   // a breath: goes on counting
    x.lib.conn.talk(A, 49)                       // 3.98 s
    expect(x.lib.player.stops).toBe(0)
    x.lib.conn.packet(A)                         // 4 s
    expect(x.lib.player.stops).toBe(1)
    await flush()
    expect(x.kinds('playback')[0]!.interrupted_by).toBe(A)
  })
  test('talked over: each answer is counted by itself', async () => {
    const x = await joined()
    for (let i = 0; i < 3; i++) {
      await x.rt.callTool('voice_speak', { text: `answer number ${i}.`, to_user_id: A })
      await flush()
      x.lib.player.startPlaying()
      x.lib.conn.talk(A, 150)
      expect(x.lib.player.stops).toBe(0)
      x.lib.player.finishPlaying()
      await flush()
    }
  })
  test('DISCORD_VOICE_BARGE_MS: 4000 by default, 400 to 60000', () => {
    const ms = (v?: string) => loadVoiceConfig(v === undefined ? {} : { DISCORD_VOICE_BARGE_MS: v }, { claudeHome: '/x/.claude' }).bargeMs
    expect([ms(), ms('2500'), ms('10'), ms('999999'), ms('abc')]).toEqual([4000, 2500, ms('400'), ms('60000'), 4000])
  })

  test('talking never pauses or stops a sound: not its requester, not for 10 s', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw play a song')
    await x.clock.advance(2000)
    await x.rt.callTool('voice_play', { path: song(x), in_reply_to: x.discord.notifications[0]!.meta.message_id })
    await flush()
    x.lib.sounds.startPlaying()
    for (let i = 0; i < 500; i++) { x.lib.conn.packet(A); x.lib.sounds.played += 20; await x.clock.advance(20) }
    expect(x.lib.sounds.status()).toBe('playing')
    expect(x.lib.sounds.stops).toBe(0)
  })

  test('speech does not wait for a sound: both play, each on its own track', async () => {
    const x = await joined()
    expect(await x.rt.callTool('voice_play', { path: song(x) })).toStartWith('playing song.wav')
    await flush(); x.lib.sounds.startPlaying()
    expect(await x.rt.callTool('voice_speak', { text: 'over the music.', to_user_id: A })).not.toContain('ahead')
    await flush(); x.lib.player.startPlaying()
    expect(x.rt.status()).toContain('saying: tts 1/1; playing: song.wav at volume 1, speed 1')
    // talking over the bot for long enough stops what it SAYS, and the music goes on
    for (let i = 0; i < 250; i++) { x.lib.conn.packet(A); x.lib.sounds.played += 20; x.lib.player.played += 20; await x.clock.advance(20) }
    expect([x.lib.player.status(), x.lib.sounds.status()]).toEqual(['idle', 'playing'])
    expect(await x.rt.callTool('voice_play', { path: song(x) })).toContain('1 ahead of it')
    expect(x.rt.status()).toContain('saying: (nothing); playing: song.wav at volume 1, speed 1 (+1 queued: song.wav)')
  })

  test('voice_stop what: speech, sounds, or both; interrupt replaces only its own track', async () => {
    const x = await joined()
    const both = async () => {
      await x.rt.callTool('voice_play', { path: song(x) }); await x.rt.callTool('voice_speak', { text: 'hello.' })
      await flush(); x.lib.sounds.startPlaying(); x.lib.player.startPlaying()
    }
    const now = () => [x.lib.player.status(), x.lib.sounds.status()]
    await both()
    expect(await x.rt.callTool('voice_stop', { what: 'sounds' })).toBe('stopped sounds; cleared 0')
    expect(now()).toEqual(['playing', 'idle'])
    expect(await x.rt.callTool('voice_stop', { what: 'speech' })).toBe('stopped speech; cleared 0')
    expect(now()).toEqual(['idle', 'idle'])
    await both()
    await x.rt.callTool('voice_speak', { text: 'no, this.', interrupt: true }); await flush()
    expect(now()).toEqual(['buffering', 'playing'])
    x.lib.player.startPlaying()
    await x.rt.callTool('voice_play', { path: song(x), interrupt: true }); await flush()
    expect(now()).toEqual(['playing', 'buffering'])
    expect(await x.rt.callTool('voice_stop', {})).toBe('stopped; cleared 0')
    expect(now()).toEqual(['idle', 'idle'])
    await expect(x.rt.callTool('voice_stop', { what: 'music' })).rejects.toThrow('what must be')
  })

  test('voice_adjust: the sound playing now, not restarted, not the queued one; what it was and what it is', async () => {
    const x = await joined()
    const adjust = (a: Record<string, unknown>) => x.rt.callTool('voice_adjust', a)
    await expect(adjust({ volume: 0.1 })).rejects.toThrow('no sound is playing')
    await x.rt.callTool('voice_play', { path: song(x), volume: 0.2 })
    await x.rt.callTool('voice_play', { path: song(x), volume: 0.7, speed: 1.5 })
    await flush(); x.lib.sounds.startPlaying()
    expect(await adjust({ volume: 0.1 })).toBe('song.wav: volume 0.2 → 0.1, speed 1')
    expect(await adjust({ speed: 9 })).toBe('song.wav: volume 0.1, speed 1 → 2')
    expect(x.rt.status()).toContain('playing: song.wav at volume 0.1, speed 2 (+1 queued: song.wav)')
    expect([x.lib.sounds.plays.length, x.lib.sounds.stops]).toEqual([1, 0])
    expect(x.lib.sounds.mixes).toEqual([{ volume: 0.2, speed: 1 }, { volume: 0.1, speed: 1 }, { volume: 0.1, speed: 2 }])
    await expect(adjust({})).rejects.toThrow('pass volume, speed or effects')
    await expect(adjust({ speed: 'fast' })).rejects.toThrow('speed must be a number 0.5-2')
    x.lib.sounds.finishPlaying(500); await flush(); await flush()
    expect(x.lib.sounds.mixes.at(-1)).toEqual({ volume: 0.7, speed: 1.5 })
  })

  test('effects: set at the start, changed one at a time while it plays, 0 = off, said in the status', async () => {
    const x = await joined(), call = (n: string, a: Record<string, unknown>) => x.rt.callTool(n, a)
    await call('voice_play', { path: song(x), effects: { reverb: 0.3, echo: 0 } })
    await flush(); x.lib.sounds.startPlaying()
    expect(x.lib.sounds.mixes.at(-1)).toEqual({ volume: 1, speed: 1, effects: { reverb: 0.3 } })
    expect(await call('voice_adjust', { speed: 0.85, effects: { pitch: -3 } })).toBe('song.wav: volume 1, speed 1 → 0.85, reverb 0.3 → pitch -3, reverb 0.3')
    expect(x.rt.status()).toContain('song.wav at volume 1, speed 0.85, pitch -3, reverb 0.3')
    expect(await call('voice_adjust', { effects: { reverb: 0, pitch: 0 } })).toContain('pitch -3, reverb 0.3 → no effects')
    expect(x.lib.sounds.mixes.at(-1)).toEqual({ volume: 1, speed: 0.85 })
    for (const [e, why] of [[{ wobble: 1 }, 'no effect called "wobble"; there are pitch, reverb'], [{ reverb: 'lots' }, 'reverb must be a number 0 to 1'], [{ constructor: 1 }, 'no effect called'], ['reverb', 'must be an object']] as const)
      await expect(call('voice_adjust', { effects: e })).rejects.toThrow(why)
  })

  test('a queue: in order, its names in the status, next: true jumps it, what: "sound" skips one', async () => {
    const x = await joined(), root = x.config.mediaRoots[0]!, call = (n: string, a: Record<string, unknown>) => x.rt.callTool(n, a)
    const wav = (n: string) => { writeFileSync(join(root, n), readFileSync(song(x))); return join(root, n) }
    const up = async () => { for (let i = 0; i < 30 && x.lib.sounds.status() !== 'buffering'; i++) await new Promise(r => setTimeout(r, 5)); x.lib.sounds.startPlaying() }
    const playing = () => /playing: (.*)/.exec(x.rt.status())![1]!.replace(/ at volume 1, speed 1/, '')
    await call('voice_play', { path: wav('a.wav') }); await up()
    expect(await call('voice_play', { path: wav('b.wav') })).toStartWith('queued b.wav')
    expect(await call('voice_play', { path: wav('c.wav') })).toContain('2 ahead of it')
    expect(await call('voice_play', { path: wav('d.wav'), next: true })).toContain('; 1 ahead of it')
    expect(playing()).toBe('a.wav (+3 queued: d.wav, b.wav, c.wav)')
    x.lib.sounds.finishPlaying(900); await flush(); await up()
    expect(playing()).toBe('d.wav (+2 queued: b.wav, c.wav)')
    expect(await call('voice_stop', { what: 'sound' })).toBe('skipped d.wav; now b.wav (+1 queued)'); await flush(); await up()
    expect(playing()).toBe('b.wav (+1 queued: c.wav)')
    x.lib.sounds.finishPlaying(900); await flush(); await up()
    expect(await call('voice_stop', { what: 'sound' })).toBe('skipped c.wav; nothing else queued')
    await expect(call('voice_stop', { what: 'sound' })).rejects.toThrow('no sound is playing')
    expect(x.discord.notifications.filter(n => n.meta.voice_event).length).toBe(0)   // a skip is not news
  })

  test('the next sound is fetched while this one plays, not before; dropped, it plays nothing and leaks nothing', async () => {
    const x = await joined(), got: string[] = []
    x.dl.fn = async u => { got.push(u); return readFileSync(song(x)) }
    await x.rt.callTool('voice_play', { path: song(x) })
    await x.rt.callTool('voice_play', { url: 'https://example.com/1.mp3' }); await x.rt.callTool('voice_play', { url: 'https://example.com/2.mp3' })
    await flush(); expect(got).toEqual([])
    x.lib.sounds.startPlaying(); await flush()
    expect(got).toEqual(['https://example.com/1.mp3'])
    x.lib.sounds.finishPlaying(900); await flush(); await flush()
    expect([got.length, x.lib.sounds.plays.length]).toEqual([1, 2])             // not fetched twice
    await x.rt.callTool('voice_stop', {}); await flush()
    expect([x.lib.sounds.status(), x.lib.sounds.plays.length]).toEqual(['idle', 2])
  })

  test('stopped while the next one is still downloading: no ffmpeg is left behind', async () => {
    const x = await joined(), gate = deferred(), long = join(x.config.mediaRoots[0]!, 'long.wav')
    spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=20', '-y', long])
    const running = () => spawnSync('pgrep', ['-c', '-P', String(process.pid), 'ffmpeg'], { encoding: 'utf8' }).stdout.trim()
    x.dl.fn = async () => { await gate.promise; return readFileSync(long) }
    await x.rt.callTool('voice_play', { path: song(x) }); await x.rt.callTool('voice_play', { url: 'https://example.com/a.mp3' })
    await flush(); x.lib.sounds.startPlaying(); await flush()
    await x.rt.callTool('voice_stop', {}); gate.resolve()
    await new Promise(r => setTimeout(r, 300))
    expect(running()).toBe('0')
  })

  test('voice_adjust while a URL is still downloading: it starts that way', async () => {
    const x = await joined(), gate = deferred()
    x.dl.fn = async () => { await gate.promise; return readFileSync(song(x)) }
    await x.rt.callTool('voice_play', { url: 'https://example.com/a.mp3' })
    await x.rt.callTool('voice_adjust', { volume: 0.3 })
    gate.resolve(); for (let i = 0; i < 20 && !x.lib.sounds.plays.length; i++) await flush()
    expect(x.lib.sounds.mixes.at(-1)).toEqual({ volume: 0.3, speed: 1 })
  })

  test('voice_stop sounds while an answer is being prepared does not drop the answer', async () => {
    const x = await joined()
    const p = x.rt.callTool('voice_speak', { text: 'still coming.' })
    await x.rt.callTool('voice_stop', { what: 'sounds' })
    expect(await p).toContain('queued 1 chunk')
    await flush()
    expect(x.lib.player.plays.length).toBe(1)
  })

  test('leaving closes the mixer', async () => {
    const x = await joined()
    await x.rt.callTool('voice_leave', {})
    expect(x.lib.mixers.at(-1)!.closed).toBe(true)
  })

  test('voice_play path guard: outside the media roots or in the state dir is refused before anything plays', async () => {
    const x = await joined()
    const outside = join(x.dir, 'outside.wav')
    writeFileSync(outside, 'x')
    await expect(x.rt.callTool('voice_play', { path: outside })).rejects.toThrow('outside the voice media roots')
    await expect(x.rt.callTool('voice_play', { url: 'http://example.com/a.mp3' })).rejects.toThrow('only https')
    await expect(x.rt.callTool('voice_play', { path: outside, url: 'https://x' })).rejects.toThrow('exactly one')
    expect(x.lib.sounds.plays.length).toBe(0)
  })

  test('voice_stop clears the queue; interrupt:true replaces what is playing', async () => {
    const x = await joined()
    await x.rt.callTool('voice_speak', { text: 'one.' })
    await x.rt.callTool('voice_speak', { text: 'two.' })
    await flush()
    x.lib.player.startPlaying()
    const r = await x.rt.callTool('voice_stop', {})
    expect(r).toBe('stopped; cleared 1')
    expect(x.lib.player.stops).toBe(1)
    await flush()
    expect(x.kinds('playback').map(p => p.interrupted_by)).toEqual(['voice_stop', 'voice_stop'])
    // interrupt:true: the new answer replaces whatever is playing.
    await x.rt.callTool('voice_speak', { text: 'three.' })
    await flush()
    x.lib.player.startPlaying()
    await x.rt.callTool('voice_speak', { text: 'four.', interrupt: true })
    await flush()
    expect(x.lib.player.stops).toBe(2)
    expect(x.kinds('playback').at(-1)!.interrupted_by).toBe('interrupt')
    expect(x.rt.status()).toContain('saying: tts 1/1')
  })
})

describe('auto-leave and restart', () => {
  test('alone for 2 minutes → leaves, with a voice_event', async () => {
    const x = await joined()
    x.discord.present = []
    await x.clock.advance(2 * 60_000 + 20_000)
    expect(x.rt.sessions.size).toBe(0)
    expect(x.lib.conn.destroyed).toBe(true)
    const ev = x.discord.notifications.find(n => n.meta.voice_event === 'left')!
    expect(ev.content).toContain('nobody else')
  })

  test('access revoked → leaves at the next tick', async () => {
    const x = await joined()
    x.discord.access = { groups: {}, guilds: {} }
    await x.clock.advance(10_001)
    expect(x.rt.sessions.size).toBe(0)
    expect(x.kinds('session').some(r => r.reason === 'access_revoked')).toBe(true)
  })

  test('30 min idle → leaves', async () => {
    const x = await joined()
    await x.clock.advance(30 * 60_000 + 10_000)
    expect(x.kinds('session').some(r => r.reason === 'idle')).toBe(true)
  })

  test('rejoin rule: < 10 min old AND no attempt in 30 min', () => {
    const now = 10_000_000
    expect(rejoinDecision({ channel_id: VC, joined_at: 0, alive_at: now - 60_000 }, null, now)).toBe('rejoin')
    expect(rejoinDecision({ channel_id: VC, joined_at: 0, alive_at: now - 10 * 60_000 }, null, now)).toBe('stale')
    expect(rejoinDecision({ channel_id: VC, joined_at: 0, alive_at: now - 60_000 }, now - 29 * 60_000, now)).toBe('cooldown')
    expect(rejoinDecision({ channel_id: VC, joined_at: 0, alive_at: now - 60_000 }, now - 31 * 60_000, now)).toBe('rejoin')
  })

  test('on restart the rejoin marker is on disk BEFORE the join is attempted', async () => {
    const x = h()
    const stateFile = join(x.dir, 'state', 'voice.json')
    await x.rt.callTool('voice_join', { channel_id: VC })
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).connections[GUILD].channel_id).toBe(VC)
    await x.rt.shutdown()
    expect(JSON.parse(readFileSync(stateFile, 'utf8')).connections[GUILD]).toBeDefined()   // kept for the rejoin
    const y = makeHarness({ DISCORD_VOICE_QA_DIR: x.config.qaDir })
    dirs.push(y.dir)
    ;(y.rt as any).stateFile = stateFile
    ;(y.rt as any).deps.stateDir = join(x.dir, 'state')
    let markerAtJoin: unknown = 'unset'
    const origJoin = y.lib.join.bind(y.lib)
    y.lib.join = () => { markerAtJoin = JSON.parse(readFileSync(stateFile, 'utf8')).rejoin_attempted_at; return origJoin() }
    await y.rt.onReady()
    expect(typeof markerAtJoin).toBe('number')
    expect(y.discord.notifications.some(n => n.meta.voice_event === 'rejoined')).toBe(true)
    // A second restart inside 30 min stays out.
    await y.rt.shutdown()
    const z = makeHarness({ DISCORD_VOICE_QA_DIR: x.config.qaDir })
    dirs.push(z.dir)
    ;(z.rt as any).stateFile = stateFile
    await z.rt.onReady()
    expect(z.lib.conns.length).toBe(0)
    expect(z.discord.notifications.some(n => n.meta.voice_event === 'not_rejoined')).toBe(true)
  })
})

describe('adapter: presence from voice states (uncached members)', () => {
  test('a voice state with no cached member still counts as present; bot-ness comes from users.fetch', async () => {
    const vs = (id: string, ch: string, member: unknown) => [id, { id, channelId: ch, member }]
    const fetched: string[] = []
    const client: any = {
      user: { id: 'BOT', username: 'tinyclaw', globalName: null },
      guilds: { cache: new Map([[GUILD, { voiceStates: { cache: new Map([vs(A, VC, null), vs(B, VC, { user: { bot: false } }), vs(C, 'elsewhere', null)] as any) } }]]) },
      users: { cache: new Map(), fetch: async (id: string) => { fetched.push(id); return { id, bot: id === A } } },
    }
    const side = makeDiscordSide(client, {} as any)
    expect(side.presentUserIds(GUILD, VC)).toEqual([A, B])
    expect(side.isBotCached(B)).toBe(false)
    expect(side.isBotCached(A)).toBeUndefined()
    expect(await side.isBot(A)).toBe(true)
    expect(fetched).toEqual([A])
    expect(side.isBotCached(A)).toBe(true)
  })
})

describe('turn observer', () => {
  test('replace = UserPromptSubmit, appended idle = Stop, both in one poll for a short turn', () => {
    const w = '🐾 working…\n', r = '📖 reading…\n', idle = '💤 idle…\n'
    expect(presenceTurnEvents(null, w)).toEqual([])
    expect(presenceTurnEvents(w + idle, w)).toEqual(['UserPromptSubmit'])
    expect(presenceTurnEvents(w, w + r)).toEqual([])
    expect(presenceTurnEvents(w + r, w + r + idle)).toEqual(['Stop'])
    expect(presenceTurnEvents(w + r + idle, w + idle)).toEqual(['UserPromptSubmit', 'Stop'])
    expect(presenceTurnEvents(w, null)).toEqual([])
  })
})

test('QA dir inside a git work tree: the runtime refuses to start', () => {
  const x = h()
  const repo = join(x.dir, 'repo')
  require('fs').mkdirSync(join(repo, '.git'), { recursive: true })
  expect(() => makeHarness({ DISCORD_VOICE_QA_DIR: join(repo, 'qa') })).toThrow('git work tree')
  expect(existsSync(join(repo, 'qa'))).toBe(false)
})
