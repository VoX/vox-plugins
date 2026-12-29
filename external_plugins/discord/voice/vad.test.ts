/**
 * Voice-activity gate. On the first real call (2026-12-18) 13 s from a mic the owner says was muted came back from the
 * transcriber as "Tinyclaw, play some country music." and was acted on. Silence must never reach the transcriber, and
 * an open mic that never stops sending must not hold up the end of a sentence.
 */
import { test, expect, describe, afterAll } from 'bun:test'
import { rmSync } from 'fs'
import { makeHarness, flush, A, B, VC, type Harness } from './fakes.test-helper'
import { loadVoiceLib } from './adapter'
import { loadOpus } from './opus'
import { PitchMeter, VoiceGate, hasPitch, pcmDb } from './vad'

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

// A packet's second byte says how loud it is; the fake decoder turns that into PCM.
const LOUD = Buffer.from([0xfc, 1, 2, 3]), QUIET = Buffer.from([0xfc, 0, 2, 3])
const decoder = () => ({ decode: (p: Buffer) => new Int16Array(960).fill(p[1] === 1 ? 3000 : 1), close: () => {} })
async function joined(env: Record<string, string> = {}): Promise<Harness> {
  const x = makeHarness({ DISCORD_VOICE_DELIVER: 'all', ...env }); dirs.push(x.dir)
  x.lib.decoder = decoder
  await x.rt.callTool('voice_join', { channel_id: VC })
  return x
}
/** Real time passes: one 20 ms packet per 20 ms. */
async function send(x: Harness, user: string, pkt: Buffer, ms: number) {
  for (let t = 0; t < ms; t += 20) { x.lib.conn.packet(user, pkt); await x.clock.advance(20) }
}
const delivered = (x: Harness) => x.discord.notifications.filter(n => !n.meta.voice_event).map(n => n.content)
const outcomes = (x: Harness) => x.kinds('outcome').map(o => o.outcome)

describe('silence never reaches the transcriber', () => {
  test('13 s of packets from a muted mic: no STT call, dropped:silence, nothing delivered, no minutes used', async () => {
    const x = await joined()
    x.gem.stt.push('Tinyclaw, play some country music.')
    await send(x, A, QUIET, 13_000)
    x.lib.conn.silence(A)
    await flush(); await x.clock.advance(5000)
    expect(x.gem.sttCalls).toBe(0)
    expect(outcomes(x)).toEqual(['dropped:silence'])
    expect(delivered(x)).toEqual([])
    expect(await x.rt.callTool('voice_status', {})).toContain('transcribed today: 0 of')
  })

  test('a click (60 ms of sound) in silence is not speech either', async () => {
    const x = await joined()
    await send(x, A, QUIET, 1000); await send(x, A, LOUD, 60); await send(x, A, QUIET, 3000)
    x.lib.conn.silence(A); await flush(); await x.clock.advance(5000)
    expect(x.gem.sttCalls).toBe(0)
    expect(outcomes(x)).toEqual(['dropped:silence'])
  })

  test('without a decoder everything still counts as voice (listening never depends on it)', async () => {
    const x = await joined()
    x.lib.decoder = null
    x.gem.stt.push('hello there')
    await send(x, A, QUIET, 1000); x.lib.conn.silence(A)
    await flush(); await x.clock.advance(5000)
    expect(delivered(x)).toEqual(['hello there'])
  })
})

describe('an open mic that never stops sending', () => {
  test('a sentence ends on silence, and the next one on the same stream is heard too', async () => {
    const x = await joined()
    x.gem.stt.push('can you hear me now'); x.gem.stt.push('say green')
    await send(x, A, QUIET, 2000); await send(x, A, LOUD, 1000)
    await send(x, A, QUIET, 3000)                                   // 0.8 s cutoff + 1.2 s merge in the test config
    expect(delivered(x)).toEqual(['can you hear me now'])          // ...while packets are still arriving
    await send(x, A, LOUD, 1000); await send(x, A, QUIET, 3000)
    expect(delivered(x)).toEqual(['can you hear me now', 'say green'])
    x.lib.conn.silence(A); await flush(); await x.clock.advance(5000)
    expect(outcomes(x)).toEqual(['delivered', 'delivered'])         // the trailing silence adds no record of its own
    expect(x.lib.conn.subscribeCalls).toEqual([A])
    // What went out is the sentence with a short lead-in and tail, not the dead air around it.
    const d = x.kinds('utterance').map(u => u.duration_ms as number)
    for (const ms of d) { expect(ms).toBeGreaterThanOrEqual(1000); expect(ms).toBeLessThanOrEqual(1000 + 300 + 200) }
    expect(x.kinds('utterance')[0]!.voiced_ms).toBe(1000)
  })

  test('60 s without a pause is handed over in parts, and the rest is still heard', async () => {
    const x = await joined()
    x.gem.stt.push('part one'); x.gem.stt.push('part two')
    await send(x, A, LOUD, 61_000); await send(x, A, QUIET, 3000)
    expect(x.gem.sttCalls).toBe(2)
    expect(delivered(x).join(' ')).toBe('part one part two')
  })

  test('removed from allowFrom mid-stream: their next utterance is excluded', async () => {
    const x = await joined()
    await send(x, A, QUIET, 100)
    x.discord.access.groups[VC].allowFrom = [B]
    await x.clock.advance(10_001)
    await send(x, A, LOUD, 1000); await send(x, A, QUIET, 3000)
    expect(x.gem.sttCalls).toBe(0)
    expect(outcomes(x)).toEqual(['dropped:excluded'])
  })
})

describe('the gate', () => {
  test('pcmDb: full scale ~0, digital silence -96, empty -96', () => {
    expect(pcmDb(new Int16Array(960).fill(32767))).toBeCloseTo(0, 1)
    expect(pcmDb(new Int16Array(960))).toBe(-96)
    expect(pcmDb(new Int16Array(0))).toBe(-96)
  })
  test('quiet speech is voice from the very first packet; a steady fan stops counting, and speech over it still does', () => {
    expect(new VoiceGate().push(-50)).toBe(true)
    const g = new VoiceGate()
    for (let i = 0; i < 50 * 30; i++) g.push(-47)                  // 30 s of fan
    expect(g.push(-47)).toBe(false)
    expect(g.push(-32)).toBe(true)
  })
  test('the real decoder: a tone is loud, silence is not', async () => {
    const lib = await loadVoiceLib()
    const level = async (amp: number) => {
      const pcm = Buffer.alloc(48000 * 2)
      for (let i = 0; i < 48000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * amp), i * 2)
      const enc = (await loadOpus()).createEncoder(1, 64_000)
      const d = lib.createDecoder()!
      expect(d).not.toBeNull()
      const dbs: number[] = []
      for (let f = 0; f < 50; f++) dbs.push(pcmDb(d.decode(enc.encode(pcm.subarray(f * 1920, (f + 1) * 1920)))))
      enc.close(); d.close()
      return dbs.sort((a, b) => a - b)[Math.floor(dbs.length / 2)]!
    }
    expect(await level(6000)).toBeGreaterThan(-30)
    expect(await level(0)).toBeLessThan(-80)
  })
})

describe('staying put', () => {
  test('alone: leaves after 2 minutes by default; DISCORD_VOICE_ALONE_MINUTES=0 and _IDLE_MINUTES=0 stay', async () => {
    const run = async (env: Record<string, string>) => {
      const x = await joined(env)
      x.discord.presentUserIds = () => []
      await x.clock.advance(45 * 60_000)
      return x.rt.callTool('voice_status', {})
    }
    expect(await run({})).toContain('not in any voice channel')
    expect(await run({ DISCORD_VOICE_ALONE_MINUTES: '0' })).toContain('not in any voice channel')   // idle still applies
    expect(await run({ DISCORD_VOICE_ALONE_MINUTES: '0', DISCORD_VOICE_IDLE_MINUTES: '0' })).toContain('listening: everything')
  })
})

// ── typing, or somebody talking ─────────────────────────────────────────────────────────────────────

const F = 960
/** A voice: a buzz of `hz` with its overtones, gliding a little. */
const voice = (i: number, hz = 140): Int16Array => Int16Array.from({ length: F }, (_, k) => {
  const t = (i * F + k) / 48_000, w = 2 * Math.PI * hz * t + 0.6 * Math.sin(2 * Math.PI * 3 * t)
  return 2500 * (Math.sin(w) + 0.6 * Math.sin(2 * w) + 0.4 * Math.sin(3 * w) + 0.2 * Math.sin(5 * w))
})
/** Typing: every 120 ms a burst of noise that has died away 40 ms later. */
let seed = 1
const noise = () => { seed = (seed * 16807) % 2147483647; return seed / 1073741823.5 - 1 }
const keys = (i: number): Int16Array => Int16Array.from({ length: F }, (_, k) => 9000 * noise() * Math.exp(-(((i * F + k) % 5760) / 480)))
const measure = (frame: (i: number) => Int16Array, packets: number, m = new PitchMeter(), g = new VoiceGate()) => {
  for (let i = 0; i < packets; i++) { const p = frame(i); m.push(p, g.push(pcmDb(p))) }
  return m.take()
}

describe('pitch', () => {
  test('a voice of any height has it; typing, noise and silence do not', () => {
    for (const hz of [85, 140, 220, 330]) expect(measure(i => voice(i, hz), 50)).toBeGreaterThan(700)
    expect(measure(keys, 250)).toBe(0)
    expect(measure(() => Int16Array.from({ length: F }, () => 4000 * noise()), 250)).toBe(0)
    expect(measure(() => new Int16Array(F), 50)).toBe(0)
  })

  test('counts from one take to the next, and longer packets count in full', () => {
    const m = new PitchMeter(), g = new VoiceGate()
    expect(measure(voice, 50, m, g)).toBeGreaterThan(700)
    expect(m.take()).toBe(0)
    for (let i = 0; i < 10; i++) m.push(Int16Array.from([0, 1, 2].flatMap(k => [...voice(3 * i + k)])), true)
    expect(m.take()).toBeGreaterThan(500)
  })

  test('a blip is not a voice, and the longer the clip the more it takes', () => {
    expect(measure(i => (i % 10 < 2 ? voice(i) : keys(i)), 250)).toBeLessThan(100)
    expect(hasPitch(80, 600)).toBe(false); expect(hasPitch(100, 600)).toBe(true)
    expect(hasPitch(300, 20_000)).toBe(false); expect(hasPitch(1200, 20_000)).toBe(true)
  })
})

describe('an open mic beside a keyboard', () => {
  // The second byte says what the packet sounds like: 1 = typing, 2 = a voice, anything else = silence.
  const TYPING = Buffer.from([0xfc, 1]), VOICE = Buffer.from([0xfc, 2]), HUSH = Buffer.from([0xfc, 0])
  const real = () => { let i = 0; return { decode: (p: Buffer) => { i++; return p[1] === 1 ? keys(i) : p[1] === 2 ? voice(i) : new Int16Array(F) }, close: () => {} } }
  async function room(): Promise<Harness> { const x = await joined(); x.lib.decoder = real; return x }
  /** One clip and what the transcriber answers, on a stream that never stops. */
  async function clip(x: Harness, user: string, pkt: Buffer, answer: string, ms = 1000) {
    x.gem.stt.push(answer); const before = x.gem.sttCalls
    await send(x, user, pkt, ms); await send(x, user, HUSH, 1800); await flush()
    if (x.gem.sttCalls === before) x.gem.stt.pop()
    return x.gem.sttCalls > before
  }

  test('typing is sent until four came back without a word, then no more; talking still is', async () => {
    const x = await room()
    for (let i = 0; i < 4; i++) expect(await clip(x, A, TYPING, '')).toBe(true)
    for (let i = 0; i < 20; i++) expect(await clip(x, A, TYPING, '')).toBe(false)
    expect(outcomes(x).at(-1)).toBe('dropped:no_pitch')
    expect(await clip(x, A, VOICE, 'is anyone there')).toBe(true)
    await x.clock.advance(5000)
    expect(delivered(x)).toEqual(['is anyone there'])
    expect(x.kinds('utterance').at(-1)!.pitched_ms as number).toBeGreaterThan(500)
  })

  test('a sentence said while typing is heard', async () => {
    const x = await room()
    for (let i = 0; i < 6; i++) await clip(x, A, TYPING, '')
    await send(x, A, TYPING, 4000)
    expect(await clip(x, A, VOICE, 'one second', 1500)).toBe(true)
  })

  test('it is per person, and does not use up their minutes', async () => {
    const x = await room()
    for (let i = 0; i < 6; i++) await clip(x, A, TYPING, '')
    expect(await clip(x, B, TYPING, '')).toBe(true)
    const status = async () => String(await x.rt.callTool('voice_status', {})).match(/transcribed today: \S+/)![0]
    const before = await status()
    for (let i = 0; i < 10; i++) await clip(x, A, TYPING, '')
    expect(await status()).toBe(before)
  })

  test('somebody who whispers keeps being heard: their clips without pitch have words in them', async () => {
    const x = await room()
    for (let i = 0; i < 12; i++) expect(await clip(x, A, TYPING, `whisper number ${i}`)).toBe(true)
  })

  test('right after an answer to them everything they say goes, a whispered yes too', async () => {
    const x = await room()
    for (let i = 0; i < 6; i++) await clip(x, A, TYPING, '')
    expect(await clip(x, A, VOICE, 'tinyclaw is the server up')).toBe(true)
    await x.clock.advance(3000)
    await x.rt.callTool('voice_speak', { text: 'it is. want a restart?', to_user_id: A })
    await flush(); x.lib.player.startPlaying(); x.lib.player.finishPlaying(900); await flush()
    expect(await clip(x, A, TYPING, 'yes')).toBe(true)
    await x.clock.advance(5 * 60_000)
    expect(await clip(x, A, TYPING, '')).toBe(false)
  })

  test('one is sent again after ten minutes, and words in it end it', async () => {
    const x = await room()
    for (let i = 0; i < 5; i++) await clip(x, A, TYPING, '')
    await x.clock.advance(10 * 60_000)
    expect(await clip(x, A, TYPING, '')).toBe(true)
    expect(await clip(x, A, TYPING, '')).toBe(false)
    await x.clock.advance(10 * 60_000)
    expect(await clip(x, A, TYPING, 'can you hear me whisper')).toBe(true)
    await x.clock.advance(10 * 60_000)
    expect(await clip(x, A, TYPING, 'and now')).toBe(true)
    expect(await clip(x, A, TYPING, 'still me')).toBe(true)
  })

  test('without a decoder, or with packets it cannot read, nobody is taken for a keyboard', async () => {
    for (const broken of [null, () => ({ decode: () => { throw new Error('bad packet') }, close: () => {} })]) {
      const x = await room(); x.lib.decoder = broken
      for (let i = 0; i < 4; i++) { x.gem.stt.push('words'); await send(x, A, TYPING, 1000); x.lib.conn.silence(A); await flush(); await x.clock.advance(3000) }
      expect(outcomes(x)).not.toContain('dropped:no_pitch'); expect(x.kinds('utterance').every(u => !('pitched_ms' in u))).toBe(true)
    }
  })
})
