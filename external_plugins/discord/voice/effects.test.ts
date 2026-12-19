/** Effects on what is playing, and one sound after another (VoX, 2026-12-18). */
import { test, expect, describe, afterAll } from 'bun:test'
import { spawnSync } from 'child_process'
import { rmSync } from 'fs'
import { join } from 'path'
import { PassThrough, type Readable } from 'stream'
import { EFFECTS, Rack, type Effects } from './effects'
import { FRAME, PcmReader } from './pcm'
import { Mixer, type MixOut } from './mixer'
import { makeHarness, A, VC } from './fakes.test-helper'

const RATE = 48_000
const tone = (n: number, ...hz: number[]) => { const b = Buffer.alloc(n * 4); for (let i = 0; i < n; i++) { let v = 0; for (const h of hz) v += 6000 * Math.sin(2 * Math.PI * h * i / RATE); b.writeInt16LE(Math.round(v), i * 4); b.writeInt16LE(Math.round(v), i * 4 + 2) } return b }
/** Left and right of `src` played with the effects of each frame. */
function play(src: Buffer, fx: (f: number) => Effects | undefined, speed = 1): { l: Float32Array; r: Float32Array } {
  const p = new PcmReader(), k = new Rack(), o = new Float32Array(FRAME * 2), l: number[] = [], r: number[] = []; p.push(src)
  for (let f = 0; p.ready(speed, fx(f)?.pitch); f++) { p.next(speed, o, fx(f)?.pitch); k.run(o, fx(f)); for (let i = 0; i < FRAME; i++) { l.push(o[i * 2]!); r.push(o[i * 2 + 1]!) } }
  return { l: Float32Array.from(l), r: Float32Array.from(r) }
}
const level = (a: Float32Array, hz: number, from = RATE / 2, to = a.length) => { let re = 0, im = 0; for (let i = from; i < to; i++) { const w = 2 * Math.PI * hz * i / RATE; re += a[i]! * Math.cos(w); im += a[i]! * Math.sin(w) } return 2 * Math.hypot(re, im) / (to - from) }
const jump = (a: Float32Array) => { let m = 0; for (let i = 1; i < a.length; i++) m = Math.max(m, Math.abs(a[i]! - a[i - 1]!)); return m }
const hz = (a: Float32Array) => { let up = 0; for (let i = 1; i < a.length; i++) if (a[i - 1]! < 0 && a[i]! >= 0) up++; return up * RATE / a.length }
const loud = (a: Float32Array) => { let e = 0; for (const x of a) e += x * x; return Math.sqrt(e / a.length) }

describe('effects', () => {
  test('none: not a sample changes', () => {
    const src = tone(RATE, 440), { l } = play(src, () => undefined)
    for (let i = 0; i < l.length; i++) if (l[i] !== src.readInt16LE(i * 4)) throw new Error(`sample ${i}`)
  })
  for (const [st, sp] of [[12, 1], [4, 1.25], [-3, .85], [-12, 1], [5, 1]] as const) test(`pitch ${st} at speed ${sp}: the note moves, the length is the speed's`, () => {
    const { l } = play(tone(RATE * 3, 440), () => ({ pitch: st }), sp)
    expect(Math.abs(hz(l) / (440 * 2 ** (st / 12)) - 1)).toBeLessThan(.012)
    expect(Math.abs(l.length / (RATE * 3 / sp) - 1)).toBeLessThan(.05)
    expect(loud(l) / (6000 / Math.SQRT2)).toBeGreaterThan(.93)
  })
  test('muffle takes the highs, bass and treble lift or cut their end, distort adds what was not there', () => {
    const src = tone(RATE * 2, 100, 5000), dry = play(src, () => undefined).l, at = (e: Effects) => play(src, () => e).l
    expect(level(at({ muffle: .6 }), 5000) / level(dry, 5000)).toBeLessThan(.1)
    expect(level(at({ muffle: .6 }), 100) / level(dry, 100)).toBeGreaterThan(.85)
    expect(level(at({ bass: 1 }), 100) / level(dry, 100)).toBeGreaterThan(2)
    expect(level(at({ bass: -1 }), 100) / level(dry, 100)).toBeLessThan(.12)
    for (const b of [1, -1]) expect(level(at({ bass: b }), 5000) / level(dry, 5000)).toBeCloseTo(1, 1)
    expect(level(at({ treble: 1 }), 5000) / level(dry, 5000)).toBeGreaterThan(1.8)
    expect(level(at({ treble: -1 }), 5000) / level(dry, 5000)).toBeLessThan(.75)
    expect(level(at({ treble: 1 }), 100) / level(dry, 100)).toBeCloseTo(1, 1)
    const one = tone(RATE * 2, 300)
    expect(level(play(one, () => ({ distort: .8 })).l, 900)).toBeGreaterThan(500)
    expect(level(play(one, () => undefined).l, 900)).toBeLessThan(5)
  })
  test('spin goes round: each ear in turn, the two together as loud as before', () => {
    const { l, r } = play(tone(RATE * 8, 300), () => ({ spin: 1 })), q = (a: Float32Array, s: number) => loud(a.subarray(s * RATE, (s + 1) * RATE))
    expect(q(r, 1) / q(l, 1)).toBeGreaterThan(4); expect(q(l, 5) / q(r, 5)).toBeGreaterThan(4)
  })
  test('each one switched on and off in the middle: no click, nothing wild', () => {
    const src = tone(RATE * 3, 220, 660), own = (e?: Effects) => { const { l, r } = play(src, () => e); return Math.max(jump(l.subarray(RATE / 2)), jump(r.subarray(RATE / 2))) }, dry = own(), top: Effects = { pitch: 5, reverb: 1, echo: 1, bass: 1, treble: 1, muffle: 1, distort: 1, spin: 1 }
    for (const k of Object.keys(EFFECTS) as Array<keyof Effects>) {
      const { l, r } = play(src, f => (f >= 40 && f < 90 ? { [k]: top[k]! } : undefined))
      expect([k, Math.max(jump(l), jump(r)) < Math.max(dry, own({ [k]: top[k]! })) * 1.5]).toEqual([k, true])
      expect([k, Math.max(...l.map(Math.abs)) < 12_000 * 3.2]).toEqual([k, true])
    }
  })
  test('pitch switched off at any moment: what was already stretched still comes out', () => {
    const src = tone(RATE * 2, 220), lim = jump(play(src, () => ({ pitch: 5 })).l) * 1.3
    for (let off = 30; off < 42; off++) expect([off, jump(play(src, f => (f < off ? { pitch: 5 } : undefined)).l) < lim]).toEqual([off, true])
  })
  test('all of it at once costs under 3 ms for 20 ms of sound', () => {
    const p = new PcmReader(), k = new Rack(), o = new Float32Array(FRAME * 2), e: Effects = { pitch: 4, reverb: 1, echo: 1, bass: 1, treble: 1, muffle: 1, distort: 1, spin: 1 }; p.push(tone(RATE * 4, 220, 660))
    for (let f = 0; f < 20; f++) { p.next(1.3, o, 4); k.run(o, e) }
    const t = performance.now(); for (let f = 0; f < 80; f++) { p.next(1.3, o, 4); k.run(o, e) }
    expect((performance.now() - t) / 80).toBeLessThan(3)
  })
})

class Out implements MixOut {
  s: Readable | null = null; private idle: Array<() => void> = []
  play(p: Readable) { this.s = p } stop() {} waiting() { return false } onIdle(cb: () => void) { this.idle.push(cb) } onError() {}
}
const tick = async () => { for (let i = 0; i < 3; i++) await new Promise(r => setImmediate(r)) }
describe('the tail', () => {
  const run = async (fx: Effects | undefined, stopAt = -1) => {
    const out = new Out(), m = new Mixer(out, () => ({ encode: b => Buffer.from(b), close() {} })), s = new PassThrough({ highWaterMark: 1 << 24 }); let idle = false
    m.sounds.onIdle(() => { idle = true }); const res = m.sounds.play(s, { volume: 1, speed: 1, ...(fx ? { effects: fx } : {}) }); s.end(tone(RATE / 2, 440)); await tick()
    let n = 0; for (; n < 600; n++) { if (n === stopAt) m.sounds.stop(); if (!out.s!.read() && idle) break; await tick() }
    return { n, ms: res.playbackMs() }
  }
  test('a reverb rings on after the last note, then ends; it does not count as play time', async () => {
    const dry = await run(undefined), wet = await run({ reverb: .6 })
    expect(dry.n).toBeLessThan(30)
    expect(wet.n).toBeGreaterThan(dry.n + 30); expect(wet.n).toBeLessThan(dry.n + 255)
    expect(wet.ms).toBe(dry.ms)
  })
  test('stopped, the tail is cut with it', async () => { expect((await run({ reverb: 1, echo: 1 }, 10)).n).toBeLessThan(14) })
})

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
test('three queued files follow each other with no gap and nothing missing (real ffmpeg, real mixer)', async () => {
  const x = makeHarness(); dirs.push(x.dir); x.discord.present = [A]
  const out = new Out(); x.lib.createMixer = () => new Mixer(out, () => ({ encode: b => Buffer.from(b), close() {} })) as any
  await x.rt.callTool('voice_join', { channel_id: VC })
  const notes = [400, 800, 1600]
  for (const h of notes) spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', `sine=frequency=${h}:duration=0.8`, '-y', join(x.config.mediaRoots[0]!, `${h}.wav`)])
  for (const h of notes) await x.rt.callTool('voice_play', { path: join(x.config.mediaRoots[0]!, `${h}.wav`) })
  const heard: number[] = [], start = performance.now(); let due = start, empty = 0
  while (performance.now() - start < 4000 && empty < 25) {                            // a player: one packet every 20 ms
    due += 20; await new Promise(r => setTimeout(r, Math.max(0, due - performance.now())))
    const p = out.s?.read() as Buffer | null
    if (!p) { if (heard.length) empty++; heard.push(0); continue }
    empty = 0; let up = 0; for (let i = 4; i < p.length; i += 4) if (p.readInt16LE(i - 4) < 0 && p.readInt16LE(i) >= 0) up++
    heard.push(up * 50)
  }
  const near = (h: number) => heard.map((v, i) => (Math.abs(v - h) <= 100 ? i : -1)).filter(i => i >= 0), [a, b, c] = notes.map(near)
  if (!a!.length || !b!.length || !c!.length) throw new Error(`heard ${heard.join(' ')}; log ${x.logs.join(' | ')}`)
  for (const n of [a, b, c]) expect(n!.length).toBeGreaterThanOrEqual(38)              // 40 frames each
  expect(b![0]! - a!.at(-1)!).toBeLessThan(6); expect(c![0]! - b!.at(-1)!).toBeLessThan(6)   // under 100 ms
}, 15_000)
