/**
 * Voice-activity gate. On the first real call (2026-12-18) 13 s from a mic the owner says was muted came back from the
 * transcriber as "Tinyclaw, play some country music." and was acted on. Silence must never reach the transcriber, and
 * an open mic that never stops sending must not hold up the end of a sentence.
 */
import { test, expect, describe, afterAll } from 'bun:test'
import { rmSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { makeHarness, flush, A, B, VC, type Harness } from './fakes.test-helper'
import { loadVoiceLib } from './adapter'
import { transcode, ttsArgs } from './ffmpeg'
import { VoiceGate, pcmDb } from './vad'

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

describe('barge-in needs speech, not packets', () => {
  async function playing(): Promise<Harness> {
    const x = await joined()
    x.gem.stt.push('tinyclaw play a song')
    await send(x, A, LOUD, 1000); await send(x, A, QUIET, 3000)
    const wav = join(x.config.mediaRoots[0]!, 'song.wav')
    spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-y', wav])
    expect(x.discord.notifications.length).toBeGreaterThan(0)
    await x.rt.callTool('voice_play', { path: wav, in_reply_to: x.discord.notifications.at(-1)!.meta.message_id })
    await flush(); x.lib.player.startPlaying()
    return x
  }
  test('silent packets do not pause the song; speech does; it resumes 1.5 s after they stop TALKING', async () => {
    const x = await playing()
    await send(x, A, QUIET, 1000)
    expect(x.lib.player.pauses).toBe(0)
    await send(x, A, LOUD, 500)
    expect(x.lib.player.pauses).toBe(1)
    await send(x, A, QUIET, 1400)
    expect(x.lib.player.unpauses).toBe(0)
    await send(x, A, QUIET, 200)                                    // the mic is still open
    expect(x.lib.player.unpauses).toBe(1)
  })
  test('a short pause between words does not resume it', async () => {
    const x = await playing()
    await send(x, A, LOUD, 500)
    for (let i = 0; i < 4; i++) { await send(x, A, QUIET, 600); await send(x, A, LOUD, 400) }
    expect(x.lib.player.pauses).toBe(1)
    expect(x.lib.player.unpauses).toBe(0)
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
  test('the real decoder (opusscript): a tone is loud, silence is not', async () => {
    const lib = await loadVoiceLib()
    const V = await import('@discordjs/voice')
    const level = async (amp: number) => {
      const pcm = Buffer.alloc(24000 * 2)
      for (let i = 0; i < 24000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * amp), i * 2)
      const tc = transcode(process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg', ttsArgs(24000), pcm)
      const res = V.createAudioResource(tc.stdout, { inputType: V.StreamType.OggOpus })
      const d = lib.createDecoder()!
      expect(d).not.toBeNull()
      const dbs: number[] = []
      for await (const p of res.playStream) dbs.push(pcmDb(d.decode(p as Buffer)))
      await tc.done; d.close()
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
