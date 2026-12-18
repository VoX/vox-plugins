/** The two tracks (VoX, 2026-12-18: "start/stop sounds and send voice responses overlapping them"). */
import { test, expect, describe } from 'bun:test'
import { PassThrough, type Readable } from 'stream'
import { Mixer, FRAME_BYTES, MAX_MISSED_FRAMES, type MixOut } from './mixer'

const flush = async () => { for (let i = 0; i < 4; i++) await new Promise(r => setImmediate(r)) }
/** `n` frames of one constant level: the encoder here is the identity, so a packet's level is the exact sum. */
const level = (v: number, n: number) => { const b = Buffer.alloc(FRAME_BYTES * n); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(v, i); return b }
const src = (v: number, n: number, end = true) => { const s = new PassThrough({ highWaterMark: 1 << 24 }); s.write(level(v, n)); if (end) s.end(); return s }

class Out implements MixOut {
  streams: Readable[] = []; stops = 0; paused = false
  private idle: Array<() => void> = []; private errs: Array<(e: Error) => void> = []
  play(p: Readable) { this.streams.push(p); p.on('error', () => {}) }
  stop() { this.stops++ }
  waiting() { return this.paused }
  onIdle(cb: () => void) { this.idle.push(cb) }
  onError(cb: (e: Error) => void) { this.errs.push(cb) }
  goIdle(e?: Error) { if (e) for (const cb of this.errs) cb(e); for (const cb of this.idle) cb() }
  /** Take `n` packets as the player would; the level of each (null: none to take). */
  async take(n: number): Promise<Array<number | null>> {
    const got: Array<number | null> = []
    for (let i = 0; i < n; i++) { const p = this.streams.at(-1)?.read() as Buffer | null; got.push(p ? p.readInt16LE(0) : null); await flush() }
    return got
  }
}
function make(encode = (b: Buffer) => Buffer.from(b)) {
  const out = new Out(), enc = { open: 0, made: 0 }, events: string[] = []
  const m = new Mixer(out, () => { enc.open++; enc.made++; return { encode, close: () => { enc.open-- } } })
  for (const t of ['speech', 'sounds'] as const) { m[t].onPlaying(() => events.push(`${t} playing`)); m[t].onIdle(() => events.push(`${t} idle`)); m[t].onError(e => events.push(`${t} error ${e.message}`)) }
  return { m, out, enc, events }
}

describe('mixer', () => {
  test('speech over a sound: the levels add while both play, and the sound goes on alone', async () => {
    const { m, out, events } = make()
    m.sounds.play(src(1000, 10)); await flush()
    expect(await out.take(2)).toEqual([1000, 1000])
    const r = m.speech.play(src(300, 3)); await flush()
    const got = await out.take(8)
    expect(got.filter(v => v === 1300).length).toBe(3)
    expect(got).toEqual([1000, 1300, 1300, 1300, 1000, 1000, 1000, 1000])   // one packet was already made
    expect(r.playbackMs()).toBe(60)
    expect(await out.take(1)).toEqual([null])
    expect(events).toEqual(['sounds playing', 'speech playing', 'speech idle', 'sounds idle'])
    expect(out.streams.length).toBe(1)
  })
  test('stopping one track leaves the other, and is heard within two packets', async () => {
    const { m, out, events } = make()
    m.sounds.play(src(1000, 50)); m.speech.play(src(300, 50)); await flush()
    expect((await out.take(5)).at(-1)).toBe(1300)
    m.sounds.stop()
    expect(m.sounds.status()).toBe('idle')
    expect((await out.take(5)).slice(1)).toEqual([300, 300, 300, 300])
    expect(m.speech.status()).toBe('playing')
    m.speech.stop(); await out.take(1)
    expect(await out.take(2)).toEqual([null, null])
    expect(events.slice(-2)).toEqual(['sounds idle', 'speech idle'])
  })
  test('loud plus loud is clipped, not wrapped round', async () => {
    const { m, out } = make()
    m.sounds.play(src(30_000, 3)); m.speech.play(src(30_000, 3)); await flush()
    expect(await out.take(1)).toEqual([32_767])
    const n = make(); n.m.sounds.play(src(-30_000, 3)); n.m.speech.play(src(-30_000, 3)); await flush()
    expect(await n.out.take(1)).toEqual([-32_768])
  })
  test('nothing to play: no stream, so no speaking ring; the next sound opens a new one, and no encoder is left over', async () => {
    const { m, out, enc } = make()
    expect(out.streams.length).toBe(0)
    m.sounds.play(src(5, 2)); await flush(); await out.take(4)
    expect(out.streams[0]!.readableEnded).toBe(true)
    m.speech.play(src(6, 2)); await flush()
    expect(out.streams.length).toBe(2)
    expect(await out.take(1)).toEqual([6])
    await out.take(4)
    expect(enc).toEqual({ open: 0, made: 2 })
  })
  test('bytes in odd pieces and a last part-frame: nothing lost, the rest is silence', async () => {
    const { m, out } = make()
    const b = level(700, 2).subarray(0, FRAME_BYTES + 100), s = new PassThrough()
    m.sounds.play(s)
    for (let i = 0; i < b.length; i += 777) { s.write(b.subarray(i, i + 777)); await flush() }
    s.end(); await flush()
    const a = out.streams[0]!.read() as Buffer; await flush(); const z = out.streams[0]!.read() as Buffer
    expect(a.equals(level(700, 1))).toBe(true)
    expect(z.subarray(0, 100).equals(level(700, 1).subarray(0, 100))).toBe(true)
    expect(z.subarray(100).every(x => x === 0)).toBe(true)
  })
  test('a streamed answer that hiccups goes on, with the music under it; one that hangs for 5 s is over', async () => {
    const { m, out, events } = make()
    m.sounds.play(src(1000, MAX_MISSED_FRAMES + 60)); const s = src(300, 2, false); m.speech.play(s); await flush()
    await out.take(30)
    expect(m.speech.status()).toBe('playing')
    s.write(level(300, 2)); await flush()
    expect((await out.take(4)).filter(v => v === 1300).length).toBe(2)
    await out.take(MAX_MISSED_FRAMES + 2)
    expect(events).toContain('speech idle')
    expect(m.sounds.status()).toBe('playing')
  })
  test('a source with no audio, an already dead one and a failing one end the track instead of wedging it', async () => {
    const { m, out, events } = make()
    const r = m.sounds.play(src(0, 0)); await flush()
    expect([m.sounds.status(), r.playbackMs()]).toEqual(['idle', 0])
    const dead = new PassThrough(); dead.destroy(); await flush()
    m.sounds.play(dead); await flush()
    expect(m.sounds.status()).toBe('idle')
    const bad = new PassThrough(); m.sounds.play(bad); bad.destroy(new Error('pipe broke')); await flush()
    expect(events).toEqual(['sounds idle', 'sounds idle', 'sounds error pipe broke', 'sounds idle'])
    expect(out.streams.length).toBe(0)
  })
  test('the next item can start from inside the idle callback, without a gap in the other track', async () => {
    const { m, out } = make()
    let next = 2
    m.speech.onIdle(() => { if (next-- > 0) m.speech.play(src(300, 2)) })
    m.sounds.play(src(1000, 30)); m.speech.play(src(300, 2)); await flush()
    const got = await out.take(20)
    expect(got.every(v => v === 1000 || v === 1300)).toBe(true)
    expect(got.filter(v => v === 1300).length).toBe(6)
  })
  test('a player that stops by itself gets a fresh stream; close() ends everything for good', async () => {
    const { m, out, enc, events } = make()
    m.sounds.play(src(9, 50)); await flush(); await out.take(2)
    out.goIdle(new Error('socket')); await flush()
    expect(out.streams.length).toBe(2)
    expect(await out.take(1)).toEqual([9])
    expect(events).toContain('sounds error socket')
    out.streams[0]!.destroy()
    m.close(); await flush()
    expect([m.sounds.status(), out.stops, enc.open]).toEqual(['idle', 1, 0])
    m.sounds.play(src(9, 5)); await flush()
    expect(out.streams.length).toBe(2)
  })
  test('an encoder that fails, or is missing: the tracks end and say why', async () => {
    const a = make(() => { throw new Error('boom') })
    a.m.sounds.play(src(1, 5)); await flush(); await a.out.take(2)
    expect(a.events.slice(-2)).toEqual(['sounds error boom', 'sounds idle'])
    const out = new Out(), m = new Mixer(out, () => { throw new Error('no Opus encoder') }), ev: string[] = []
    m.speech.onError(e => ev.push(e.message)); m.speech.play(src(1, 5)); await flush()
    expect([ev, m.speech.status()]).toEqual([['no Opus encoder'], 'idle'])
  })
  test('the volume of what is playing changes within one packet, sliding, and only on its own track', async () => {
    const { m, out, events } = make()
    const r = m.sounds.play(src(1000, 40), { volume: 0.4, speed: 1 }); m.speech.play(src(300, 40)); await flush()
    expect(await out.take(3)).toEqual([700, 700, 700])
    m.sounds.adjust({ volume: 0.1, speed: 1 })
    const ps: Buffer[] = []
    for (let i = 0; i < 4; i++) { ps.push(out.streams[0]!.read() as Buffer); await flush() }
    const v = Buffer.concat(ps), s = Array.from({ length: v.length / 4 }, (_, i) => v.readInt16LE(i * 4))
    expect([s[0], s.at(-1)]).toEqual([700, 400])
    for (let i = 1; i < s.length; i++) expect(s[i - 1]! - s[i]!).toBeOneOf([0, 1])
    expect(out.streams.length).toBe(1)
    expect(events.sort()).toEqual(['sounds playing', 'speech playing'])
    expect(r.playbackMs()).toBeGreaterThan(100)                        // not restarted
  })
  test('speed 2 takes half as many packets; a change before the first one counts too', async () => {
    const { m, out } = make()
    const s = src(1000, 40, false); m.sounds.play(s, { volume: 1, speed: 1 }); m.sounds.adjust({ volume: 0.5, speed: 2 }); s.end(); await flush()
    const got = (await out.take(60)).filter(v => v !== null)
    expect(got.length).toBe(20)
    expect(got[5]).toBe(500)
    m.sounds.adjust({ volume: 1, speed: 1 })                            // nothing playing: nothing happens
    expect(m.sounds.status()).toBe('idle')
  })
  test('while nobody takes the packets the track says so, and nothing is lost', async () => {
    const { m, out } = make()
    m.sounds.play(src(4, 5)); await flush(); await out.take(1)
    out.paused = true
    expect(m.sounds.status()).toBe('autopaused')
    out.paused = false
    expect((await out.take(6)).filter(v => v === 4).length).toBe(4)
  })
})
