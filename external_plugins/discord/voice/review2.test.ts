/**
 * Regression tests for review 4 (two independent reviews of 6c5ba80..5c8609a). Each test is named after the
 * finding; most are the reviewers' own scenarios (fable1 X1-X13, fable2 P1-P13) turned into assertions.
 */

import { test, expect, describe, afterAll } from 'bun:test'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { makeHarness, flush, deferred, A, B, C, VC, GUILD, type Harness } from './fakes.test-helper'
import { computeFlags } from './report'
import { VOICE_INSTRUCTIONS, VOICE_TOOL_DEFS } from './tools'
import { fitMessage } from './session'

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
function wavIn(x: Harness, name = 'song.wav', secs = 1): string {
  const p = join(x.dir, 'media', name)
  spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', `sine=duration=${secs}`, '-y', p])
  return p
}
const outcomesOf = (x: Harness, user: string) => {
  const ids = new Set(x.kinds('utterance').filter(u => u.user_id === user).map(u => u.id))
  return x.kinds('outcome').filter(o => ids.has(o.id)).map(o => o.outcome)
}

/** A TTS response that delivers `audioMs` of audio, then stalls with the socket open until aborted. */
function stallingTts(audioMs: number) {
  return (init: any) => {
    const pcm = Buffer.alloc(Math.round((24000 * 2 * audioMs) / 1000))
    const ev = `data: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: pcm.toString('base64') } })}\n\n`
    let ctl!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start(c) { ctl = c; c.enqueue(new TextEncoder().encode(ev)) } })
    init.signal?.addEventListener('abort', () => { try { ctl.error(new Error('aborted')) } catch {} })
    return { ok: true, status: 200, body, text: async () => '' }
  }
}

describe('major 1: the follow-up window opens when the answer PLAYS, one window per person', () => {
  test('an answer queued behind a song does not make the asker\'s chatter "addressed" while it waits (fable1 X3, fable2 P4)', async () => {
    const x = await joined()
    const wav = wavIn(x, 'song.wav', 5)
    await say(x, B, 50, 'tinyclaw play a song')
    await x.clock.advance(2000)
    await x.rt.callTool('voice_play', { path: wav, in_reply_to: delivered(x)[0]!.meta.message_id })
    await flush(); x.lib.player.startPlaying()
    await x.clock.advance(3000)
    await say(x, A, 50, 'tinyclaw what time is it')
    await x.clock.advance(2000)
    const q = delivered(x).find(d => d.meta.user_id === A)!
    const r = await x.rt.callTool('voice_speak', { text: 'it is four.', to_user_id: A, in_reply_to: q.meta.message_id })
    expect(r).toContain('1 item ahead of it')
    for (const t of ['did you see the game last night', 'bob pass me the chips', 'anyway what are we doing saturday']) {
      x.lib.player.played += 6000                           // the song is making progress (the fake player's clock)
      await x.clock.advance(4000); await say(x, A, 50, t); await x.clock.advance(2000)
    }
    expect(delivered(x).filter(d => d.meta.user_id === A).length).toBe(1)
    // The song ends, the answer plays and ends: NOW A's "and tomorrow?" is a follow-up.
    x.lib.player.finishPlaying(30_000); await flush(); await flush()
    x.lib.player.startPlaying(); x.lib.player.finishPlaying(900); await flush()
    await say(x, A, 50, 'and tomorrow')
    await x.clock.advance(2000)
    expect(delivered(x).filter(d => d.meta.user_id === A).map(d => d.content)).toEqual(['tinyclaw what time is it', 'and tomorrow'])
  })

  test('answering B while A\'s window is open does not erase A\'s window', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw what time is it'); await x.clock.advance(2000)
    await x.rt.callTool('voice_speak', { text: 'four.', to_user_id: A })
    await flush(); x.lib.player.startPlaying(); x.lib.player.finishPlaying(500); await flush()
    await x.clock.advance(3500)
    await say(x, B, 50, 'tinyclaw and the date'); await x.clock.advance(2000)
    await x.rt.callTool('voice_speak', { text: 'the eighteenth.', to_user_id: B })
    await flush(); x.lib.player.startPlaying(); await flush()
    await x.clock.advance(3500)
    await say(x, A, 50, 'thanks and the weather'); await x.clock.advance(2000)
    expect(delivered(x).map(d => d.content)).toContain('thanks and the weather')
  })
})

describe('major 2: the open-mic throttle', () => {
  test('five "okay / thanks / bye" do not get a later name-call dropped untranscribed (fable1 X2)', async () => {
    const x = await joined()
    for (const t of ['okay', 'thanks', 'okay', 'thank you', 'bye']) { await say(x, A, 30, t); await x.clock.advance(2000) }
    const stt = x.gem.sttCalls
    await say(x, A, 50, 'tinyclaw what time is it'); await x.clock.advance(2000)
    expect(x.gem.sttCalls).toBe(stt + 1)
    expect(delivered(x).map(d => d.content)).toEqual(['tinyclaw what time is it'])
  })

  test('real noise still throttles, but only for 2 minutes', async () => {
    const x = await joined()
    for (let i = 0; i < 5; i++) { await say(x, A, 30, '[laughs]'); await x.clock.advance(2000) }
    const stt = x.gem.sttCalls
    await say(x, A, 50); await x.clock.advance(2000)             // throttled: never sent to STT
    expect(outcomesOf(x, A).at(-1)).toBe('dropped:noise')
    expect(x.gem.sttCalls).toBe(stt)
    // Two minutes later one more cough: the old history has aged out, so a name-call right after is heard.
    await x.clock.advance(125_000)
    await say(x, A, 30, '[coughs]'); await x.clock.advance(2000)
    await say(x, A, 50, 'tinyclaw hello again'); await x.clock.advance(2000)
    expect(delivered(x).map(d => d.content)).toEqual(['tinyclaw hello again'])
  })

  test('"Okay." answering the bot\'s question inside the follow-up window is delivered (fable1 X2b)', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw the server is down'); await x.clock.advance(2000)
    await x.rt.callTool('voice_speak', { text: 'want me to restart it?', to_user_id: A })
    await flush(); x.lib.player.startPlaying(); x.lib.player.finishPlaying(900); await flush()
    await x.clock.advance(3000)                             // past the 3 s per-channel rate cap
    await say(x, A, 30, 'Okay.'); await x.clock.advance(2000)
    expect(delivered(x).map(d => d.content)).toEqual(['tinyclaw the server is down', 'Okay.'])
    // Outside any window it is still treated as an STT hallucination.
    await x.clock.advance(60_000)
    await say(x, B, 30, 'Okay.'); await x.clock.advance(2000)
    expect(outcomesOf(x, B)).toEqual(['dropped:hallucination'])
  })
})

describe('major 3: a TTS stream that stalls mid-answer', () => {
  test('the player running dry on an unfinished stream is "starved": the rest is dropped, the queue moves on at once, QA flags it (fable1 e6b)', async () => {
    const x = h()
    const orig = x.gem.fetch
    let calls = 0
    const signals: AbortSignal[] = []
    ;(x.rt as any).deps.fetch = async (url: string, init: any) => {
      if (!url.includes('/interactions')) return orig(url, init)
      calls++
      signals.push(init.signal)
      return calls === 1 ? stallingTts(1000)(init) : orig(url, init)
    }
    await x.rt.callTool('voice_join', { channel_id: VC })
    const long = 'This is a fairly ordinary sentence that goes on for a while. '.repeat(12)
    await x.rt.callTool('voice_speak', { text: long })
    await flush(); x.lib.player.startPlaying()
    // The library plays the second it has, then its 5 s allowance of silence, then goes idle.
    x.lib.player.finishPlaying(1000); await flush()
    expect(signals[0]!.aborted).toBe(true)
    await x.rt.callTool('voice_speak', { text: 'second answer.' })
    await flush()
    expect(x.lib.player.plays.length).toBe(2)            // the second answer is playing, not waiting 120 s
    const pb = x.kinds('playback')[0]!
    expect(pb.interrupted_by).toBe('starved')
    expect(x.kinds('error').filter(e => e.component === 'tts').length).toBe(1)
    const f = computeFlags(x.qa(), { since: 0, now: x.clock.now() + 120_000 })
    expect(f.flags.find(fl => fl.flag === 9)!.ids).toContain(String(pb.response_id))
  })

  test('a preparing item whose input never resolves is skipped by the watchdog (it now covers preparing)', async () => {
    const x = h()
    const orig = x.gem.fetch
    let calls = 0
    ;(x.rt as any).deps.fetch = async (url: string, init: any) => {
      if (!url.includes('/interactions')) return orig(url, init)
      return ++calls === 2 ? new Promise(() => {}) : orig(url, init)   // chunk 2's request hangs
    }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.callTool('voice_speak', { text: 'This is a fairly ordinary sentence that goes on for a while. '.repeat(12) })
    await flush(); x.lib.player.startPlaying(); x.lib.player.finishPlaying(4000); await flush()
    await x.clock.advance(17_000)
    expect(x.kinds('playback')[0]!.interrupted_by).toBe('stalled')
  })

  test('a failed MIDDLE chunk ends the answer there: no hole, marked tts_error, logged once (fable1 X7)', async () => {
    const x = h()
    const orig = x.gem.fetch
    let calls = 0
    ;(x.rt as any).deps.fetch = async (url: string, init: any) => {
      if (!url.includes('/interactions')) return orig(url, init)
      return ++calls === 2 ? { ok: false, status: 503, text: async () => 'overloaded' } : orig(url, init)
    }
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.callTool('voice_speak', { text: 'This is a fairly ordinary sentence that goes on for a while. '.repeat(25) })
    await flush(); x.lib.player.startPlaying(); x.lib.player.finishPlaying(4000)
    for (let i = 0; i < 5; i++) await flush()
    expect(calls).toBe(2)                                  // chunk 3 was never requested
    expect(x.lib.player.plays.length).toBe(1)               // nothing played around the hole
    expect(x.kinds('playback')[0]!.interrupted_by).toBe('tts_error')
    expect(x.kinds('error').filter(e => e.component === 'tts').length).toBe(1)
  })
})

describe('major 4: merging is bounded', () => {
  test('a question followed by non-stop chatter is delivered within ~5 s, without the chatter (fable1 X13, fable2 P13)', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw what time is it')
    for (let i = 0; i < 8; i++) { await x.clock.advance(1000); await say(x, A, 50, `and then he said the thing about the stuff number ${i}`) }
    await x.clock.advance(3000)
    const d = delivered(x)
    expect(d.length).toBe(1)
    expect(d[0]!.content.startsWith('tinyclaw what time is it')).toBe(true)
    expect(d[0]!.content.length).toBeLessThan(600)
    expect(outcomesOf(x, A)).toContain('not_addressed')
  })
})

describe('major 5: a notice counts only for what it said', () => {
  test('told before qaAudio was on → told again before being recorded with audio (fable2 P1)', async () => {
    const x = await joined()
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)              // C is told: transcribed + logged, no audio
    x.discord.present = [A, B]                              // C leaves
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    await x.clock.advance(10_001)                           // new notice for A and B only
    const before = x.discord.posts.length
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)              // C returns
    const forC = x.discord.posts.slice(before).filter(p => p.mentions.includes(C))
    expect(forC.length).toBe(1)
    expect(forC[0]!.text).toContain('audio is recorded')
  })

  test('across a leave and rejoin in the same process (fable2 P2)', async () => {
    const x = await joined()
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)
    await x.rt.callTool('voice_leave', {})
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    x.discord.present = [A, B]
    await x.rt.callTool('voice_join', { channel_id: VC })
    const before = x.discord.posts.length
    await say(x, C, 50, 'tinyclaw hi')                      // C speaks without rejoining the call event
    await x.clock.advance(1000)
    expect(x.discord.posts.slice(before).filter(p => p.mentions.includes(C)).length).toBe(1)
    expect(outcomesOf(x, C)).toEqual(['dropped:no_notice'])
    const ad = join(x.rt.qa.dir, 'audio')
    expect(existsSync(ad) ? readdirSync(ad) : []).toEqual([])
  })

  test('a speak-only session does not post the LISTENING notice when qa/qaAudio widen (fable2 m13)', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off' }
    await x.rt.callTool('voice_join', { channel_id: VC })
    const before = x.discord.posts.length
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off', qaAudio: true }
    await x.clock.advance(10_001)
    expect(x.discord.posts.slice(before)).toEqual([])
  })

  test('the join notice pings the people already in the call (fable2 m12)', async () => {
    const x = await joined()
    expect(x.discord.posts[0]!.mentions.sort()).toEqual([A, B].sort())
    expect(x.discord.posts[0]!.text).toContain(`<@${A}>`)
  })
})

describe('major 6: retention without the flag', () => {
  test('`voice-qa-report.ts --prune` prunes the log, audio and reports with no DISCORD_VOICE set', () => {
    const x = h()
    const q = x.rt.qa
    const old = new Date(Date.now() - 40 * 86_400_000).toISOString(), fresh = new Date().toISOString()
    writeFileSync(q.file, [JSON.stringify({ kind: 'session', ts: old, reason: 'join' }), JSON.stringify({ kind: 'session', ts: fresh, reason: 'join' })].join('\n') + '\n')
    mkdirSync(join(q.dir, 'audio'), { recursive: true }); mkdirSync(join(q.dir, 'reports'), { recursive: true })
    const oldAudio = join(q.dir, 'audio', 'u_old.ogg'); writeFileSync(oldAudio, 'x')
    const t = (Date.now() - 8 * 86_400_000) / 1000; utimesSync(oldAudio, t, t)
    const cli = join(import.meta.dir, '..', 'tools', 'voice-qa-report.ts')
    const env = { PATH: process.env.PATH ?? '', HOME: x.dir }
    const r = spawnSync(process.execPath, [cli, '--prune', '--dir', q.dir], { encoding: 'utf8', env })
    expect(r.status).toBe(0)
    expect(r.stdout).toContain('pruned 1 record')
    expect(q.readAll().map(rec => rec.ts)).toEqual([fresh])
    expect(existsSync(oldAudio)).toBe(false)
    const missing = spawnSync(process.execPath, [cli, '--prune', '--dir', join(x.dir, 'nope')], { encoding: 'utf8', env })
    expect(missing.status).toBe(2)
  })
})

describe('echo: the bot\'s own voice through someone\'s open mic', () => {
  test('while the bot speaks (and 1.5 s after), speech that is mostly its own words is dropped:echo; a real interjection is not', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw is the server up'); await x.clock.advance(2000)
    await x.rt.callTool('voice_speak', { text: 'yes, the server is up and running fine.', to_user_id: A })
    await flush(); x.lib.player.startPlaying()
    await say(x, A, 50, 'the server is up and running'); await x.clock.advance(2000)
    expect(outcomesOf(x, A).at(-1)).toBe('dropped:echo')
    await say(x, B, 50, 'tinyclaw how many players are on'); await x.clock.advance(3500)
    expect(delivered(x).map(d => d.content)).toContain('tinyclaw how many players are on')
    x.lib.player.finishPlaying(2000); await flush()
    await x.clock.advance(3000)
    await say(x, A, 50, 'is the server up for everyone'); await x.clock.advance(2000)
    expect(outcomesOf(x, A).at(-1)).not.toBe('dropped:echo')
  })
})

describe('minors', () => {
  test('a file that plays 0 ms (an unreadable/unsupported file) is an error and flag 9 (fable1 #5)', async () => {
    const x = await joined()
    const wav = wavIn(x)
    await x.rt.callTool('voice_play', { path: wav })
    await flush(); x.lib.player.startPlaying(); x.lib.player.finishPlaying(0); await flush()
    expect(x.kinds('error').some(e => String(e.code).includes('nothing played'))).toBe(true)
    const pb = x.kinds('playback')[0]!
    expect(pb.interrupted_by).toBe('nothing_played')
    const f = computeFlags(x.qa(), { since: 0, now: x.clock.now() + 120_000 })
    expect(f.flags.find(fl => fl.flag === 9)!.ids).toContain(String(pb.response_id))
  })

  test('voice_play of an M4A with its index at the END actually produces audio (seekable fd, fable1 #5 / fable2 m4)', async () => {
    const x = await joined()
    const m4a = join(x.dir, 'media', 'memo.m4a')
    spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:a', 'aac', '-b:a', '128k', '-y', m4a])
    let bytes = 0
    const play0 = x.lib.player.play.bind(x.lib.player)
    let ended!: () => void
    const done = new Promise<void>(r => { ended = r })
    x.lib.player.play = (ogg: any) => { ogg.on('data', (d: Buffer) => { bytes += d.length }); ogg.on('end', () => ended()); return play0(ogg) }
    await x.rt.callTool('voice_play', { path: m4a })
    await done
    expect(bytes).toBeGreaterThan(100_000)
  })

  test('a failed late-joiner notice is retried when they next speak, not 10 minutes later (fable1 X6)', async () => {
    const x = await joined()
    x.discord.present = [A, B, C]
    x.discord.failPost = true
    await x.rt.onVoiceStateUpdate(C, null, VC)
    x.discord.failPost = false
    await x.clock.advance(60_000)
    await say(x, C, 50, 'tinyclaw hi')
    expect(x.discord.posts.filter(p => p.mentions.includes(C)).length).toBe(1)
  })

  test('a widening notice that keeps failing is logged at most every 10 minutes (fable1 X12)', async () => {
    const x = await joined()
    x.discord.failPost = true
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    await x.clock.advance(60_000)
    expect(x.kinds('error').filter(e => e.component === 'notice').length).toBe(1)
  })

  test('the mirror post does not gate playback; a 2000-char answer\'s mirror fits Discord\'s limit (fable1 X1, #14)', async () => {
    const x = await joined()
    x.discord.postGate = deferred()
    const speaking = x.rt.callTool('voice_speak', { text: 'hello there.' })
    await flush(); await flush()
    expect(x.lib.player.plays.length).toBe(1)
    x.discord.postGate.resolve()
    expect(await speaking).toContain('mirrored')
    expect(fitMessage('🔊 ' + 'a'.repeat(2000)).length).toBeLessThanOrEqual(2000)
    expect(fitMessage('x'.repeat(1998) + '😀😀')).not.toMatch(/[\uD800-\uDBFF]…$/)
  })

  test('a throw inside start() leaves no zombie session (fable1 X4)', async () => {
    const x = h()
    const join0 = x.lib.join.bind(x.lib)
    let n = 0
    ;(x.lib as any).join = (...a: any[]) => { if (++n === 1) throw new Error('boom'); return join0(...(a as [])) }
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('boom')
    expect(x.rt.sessions.size).toBe(0)
    expect(await x.rt.callTool('voice_join', { channel_id: VC })).toContain('joined')
  })

  test('voice.qa:false: no session record names anyone or carries notice text (fable1 #11)', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, qa: false }
    await x.rt.callTool('voice_join', { channel_id: VC })
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)
    await x.rt.callTool('voice_leave', {})
    const raw = readFileSync(x.rt.qa.file, 'utf8')
    for (const id of [A, B, C]) expect(raw).not.toContain(id)
    expect(x.kinds('session').every(r => r.present === undefined && r.notice === undefined)).toBe(true)
  })

  test('/voice forget by someone with no records keeps the saved reports; a cooldown; usage.json forgets them too (fable2 P7, P8)', async () => {
    const x = await joined()
    await say(x, A, 50, 'tinyclaw hi'); await x.clock.advance(2000)
    const rep = join(x.rt.qa.dir, 'reports'); mkdirSync(rep, { recursive: true })
    writeFileSync(join(rep, 'r.txt'), 'report')
    expect(await x.rt.slash(C, 'forget', GUILD)).toContain('deleted 0 saved QA reports')
    expect(existsSync(join(rep, 'r.txt'))).toBe(true)
    expect(JSON.parse(readFileSync(join(x.rt.qa.dir, 'usage.json'), 'utf8')).by_user[A]).toBeGreaterThan(0)
    await x.rt.slash(A, 'forget', GUILD)
    expect(existsSync(join(rep, 'r.txt'))).toBe(false)
    expect(JSON.parse(readFileSync(join(x.rt.qa.dir, 'usage.json'), 'utf8')).by_user[A]).toBeUndefined()
    expect(await x.rt.slash(A, 'forget', GUILD)).toContain('try again in')
  })

  test('two overlapping forgets both stick; records written during a forget are filtered too (fable2 P3, fable1 #16)', async () => {
    const x = h()
    const q = x.rt.qa
    const lines: string[] = []
    for (let i = 0; i < 4000; i++) lines.push(JSON.stringify({ kind: 'utterance', ts: new Date().toISOString(), id: `u${i}`, user_id: i % 2 ? A : B, channel: VC }))
    writeFileSync(q.file, lines.join('\n') + '\n')
    const fa = q.forget(A), fb = q.forget(B)
    // Write while A's rewrite is actually in progress (appends are being held).
    while ((q as any).held === null) await new Promise(r => setImmediate(r))
    q.write('transcript', { id: 'late', user_id: A, text: 'written while forgetting' })
    q.write('session', { reason: 'unrelated' })
    await Promise.all([fa, fb])
    const left = q.readAll()
    expect(left.filter(r => r.user_id === A || r.user_id === B)).toEqual([])
    expect(left.map(r => r.reason)).toEqual(['unrelated'])
  })

  test('opt-out while an utterance is in STT deletes its saved audio (fable2 P5)', async () => {
    const x = h()
    x.discord.access.groups[VC].voice = { enabled: true, qaAudio: true }
    await x.rt.callTool('voice_join', { channel_id: VC })
    const hold = deferred()
    await say(x, A, 50, async () => { await hold.promise; return 'tinyclaw my address is' })
    const ad = join(x.rt.qa.dir, 'audio')
    expect(readdirSync(ad).length).toBe(1)
    await x.rt.slash(A, 'optout', GUILD)
    hold.resolve(); await flush(); await flush()
    expect(readdirSync(ad)).toEqual([])
    expect(outcomesOf(x, A)).toEqual(['dropped:optout_midway'])
  })

  test('turning listening off drops what is already in STT (fable2 P6)', async () => {
    const x = await joined()
    const hold = deferred()
    await say(x, A, 50, async () => { await hold.promise; return 'tinyclaw delete the channel' })
    x.discord.access.groups[VC].voice = { enabled: true, deliver: 'off' }
    await x.clock.advance(10_001)
    hold.resolve(); await flush(); await x.clock.advance(3000)
    expect(delivered(x)).toEqual([])
    expect(outcomesOf(x, A)).toEqual(['dropped:listening_off'])
  })

  test('the digest reads only the last day, streamed', async () => {
    const x = h()
    const old = new Date(x.clock.now() - 3 * 86_400_000).toISOString()
    x.rt.qa.write('session', { reason: 'now' })
    writeFileSync(x.rt.qa.file, JSON.stringify({ kind: 'session', ts: old, reason: 'old' }) + '\n' + readFileSync(x.rt.qa.file, 'utf8'))
    expect((await x.rt.qa.recordsSince(x.clock.now() - 86_400_000)).map(r => r.reason)).toEqual(['now'])
  })

  test('instructions match the code: real media roots, an absolute report command, nine flags (fable1 #15, fable2 m15)', () => {
    const play = VOICE_TOOL_DEFS.find(t => t.name === 'voice_play')!
    expect(play.description).not.toContain('or the session scratch dir)')   // the old, wrong claim
    expect(play.description).toContain('NOT /tmp')
    const m = VOICE_INSTRUCTIONS.match(/bun (\/\S+voice-qa-report\.ts)/)
    expect(m).not.toBeNull()
    expect(existsSync(m![1]!)).toBe(true)
    const cli = readFileSync(join(import.meta.dir, '..', 'tools', 'voice-qa-report.ts'), 'utf8')
    expect(cli).not.toContain('six flags')
  })

  test('a bot with no usable spoken name joins speak-only and says why (fable2 P9)', async () => {
    const x = h()
    x.discord.names = { username: 'BMO', displayName: 'bot', guildName: null }
    const r = await x.rt.callTool('voice_join', { channel_id: VC })
    expect(r).toContain('listening: off')
    expect(r).toContain('voice.names')
    expect(x.discord.posts[0]!.text).toContain('not listening')
  })

  test('dmPolicy "disabled" turns voice off too (fable2 P10)', async () => {
    const x = h()
    x.discord.access.dmPolicy = 'disabled'
    await expect(x.rt.callTool('voice_join', { channel_id: VC })).rejects.toThrow('not enabled')
  })

  test('the bot filter fails closed: a failed bot lookup means no notice and no capture (fable2 P11)', async () => {
    const x = await joined()
    x.discord.bots.delete(C)
    ;(x.discord as any).isBot = async (u: string) => { if (u === C) throw new Error('REST 500'); return x.discord.bots.get(u) ?? false }
    x.discord.present = [A, B, C]
    await x.rt.onVoiceStateUpdate(C, null, VC)
    expect(x.discord.posts.filter(p => p.mentions.includes(C))).toEqual([])
    await say(x, C, 50, 'tinyclaw i am definitely a human'); await x.clock.advance(2000)
    expect(delivered(x)).toEqual([])
    expect(x.gem.sttCalls).toBe(0)
  })

  test('an unreadable optouts.json fails closed: moved aside, and nobody is listened to (fable2 P12)', async () => {
    const x = h()
    const f = (x.rt as any).optoutFile as string
    writeFileSync(f, '["100000000000000001", tru')
    const { VoiceRuntime } = await import('./runtime')
    const rt2 = new VoiceRuntime({ ...(x.rt as any).deps })
    expect(existsSync(`${f}.corrupt`)).toBe(true)
    const r = await rt2.callTool('voice_join', { channel_id: VC })
    expect(r).toContain('listening: off')
    expect(r).toContain('opt-outs could not be read')
    expect(rt2.qa.readAll().some(e => e.kind === 'error' && e.component === 'optouts')).toBe(true)
  })
})
