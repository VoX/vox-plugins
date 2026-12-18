/** Speed while it plays, pitch kept (VoX, 2026-12-18). */
import { test, expect, describe } from 'bun:test'
import { PcmReader, FRAME } from './pcm'

const stereo = (n: number, f: (i: number) => number) => { const b = Buffer.alloc(n * 4); for (let i = 0; i < n; i++) { const v = Math.round(f(i)); b.writeInt16LE(v, i * 4); b.writeInt16LE(-v >> 1, i * 4 + 2) } return b }
const tone = (hz: number, amp: number) => (i: number) => amp * Math.sin(2 * Math.PI * hz * i / 48_000)
const song = (i: number) => tone(220, 5000)(i) + tone(554.4, 3000)(i) + tone(1318.5, 2000)(i)
/** Everything the reader gives at `speed(frame)`, left channel; the source arrives in odd pieces as it is needed. */
function run(src: Buffer, speed: (f: number) => number): Float32Array {
  const r = new PcmReader(), out: number[] = [], o = new Float32Array(FRAME * 2)
  let sent = 0
  for (let f = 0; ; f++) {
    while (sent < src.length && !r.ready(speed(f))) { r.push(src.subarray(sent, sent + 5003)); sent += 5003 }
    if (sent >= src.length && r.left() === 0) break
    r.next(speed(f), o)
    for (let i = 0; i < FRAME; i++) out.push(o[i * 2]!)
  }
  return Float32Array.from(out)
}
const jump = (a: Float32Array, to = a.length) => { let m = 0; for (let i = 1; i < to; i++) m = Math.max(m, Math.abs(a[i]! - a[i - 1]!)); return m }

describe('speed', () => {
  test('1: every sample as it came, both channels, whatever the pieces', () => {
    const src = stereo(48_000, i => (i * 7919) % 20_011 - 10_000), a = run(src, () => 1)
    expect(a.length).toBe(48_000)
    for (let i = 0; i < a.length; i++) if (a[i] !== src.readInt16LE(i * 4)) throw new Error(`sample ${i}`)
  })
  for (const v of [0.5, 0.8, 1.25, 1.5, 2]) test(`${v}: ${v}x as fast, same pitch, no clicks`, () => {
    const a = run(stereo(48_000 * 4, tone(440, 8000)), () => v)
    expect(Math.abs(a.length / (48_000 * 4 / v) - 1)).toBeLessThan(0.02)
    let up = 0; const n = a.length - 4 * FRAME
    for (let i = 1; i < n; i++) if (a[i - 1]! < 0 && a[i]! >= 0) up++
    expect(Math.abs(up / (n / 48_000) - 440)).toBeLessThan(5)
    expect(jump(a, n)).toBeLessThan(8000 * 2 * Math.PI * 440 / 48_000 * 1.3)
    let e = 0; for (let i = 0; i < n; i++) e += a[i]! ** 2
    expect(Math.sqrt(2 * e / n) / 8000).toBeGreaterThan(0.95)        // no dips where the pieces join
  })
  test('a chord keeps its notes at 2x', () => {
    const a = run(stereo(48_000 * 4, song), () => 2)
    let e = 0; for (const x of a) e += x * x
    expect(Math.sqrt(e / a.length) / Math.sqrt((5000 ** 2 + 3000 ** 2 + 2000 ** 2) / 2)).toBeGreaterThan(0.85)
  })
  test('changed while it plays, there and back: no jump, and at 1 again the source goes on untouched', () => {
    const src = stereo(48_000 * 4, song), a = run(src, f => (f < 50 ? 1 : f < 80 ? 2 : f < 110 ? 0.5 : 1))
    const own = jump(run(src, () => 1))
    expect(jump(a, a.length - 2 * FRAME)).toBeLessThan(own * 1.5)
    const tail = a.subarray(120 * FRAME, 121 * FRAME)
    let found = false
    for (let p = 90 * FRAME; p < 150 * FRAME && !found; p++) { found = true; for (let i = 0; i < 400; i++) if (src.readInt16LE((p + i) * 4) !== tail[i]) { found = false; break } }
    expect(found).toBe(true)
  })
  test('silence, a few samples, nothing at all', () => {
    expect(run(stereo(9600, () => 0), () => 1.5).every(x => x === 0)).toBe(true)
    expect(run(stereo(100, () => 500), () => 2).length).toBe(FRAME)
    expect(run(Buffer.alloc(0), () => 2).length).toBe(0)
    expect(run(Buffer.alloc(3), () => 1).length).toBe(0)
  })
  test('the slowest case is cheap: under 1 ms for 20 ms of sound', () => {
    const r = new PcmReader(), o = new Float32Array(FRAME * 2); r.push(stereo(48_000 * 4, song))
    const t = performance.now(); for (let f = 0; f < 90; f++) r.next(2, o)
    expect((performance.now() - t) / 90).toBeLessThan(1)
  })
})
