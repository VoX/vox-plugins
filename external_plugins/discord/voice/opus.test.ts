/** Codecs side by side: opusscript's own wrapper overwrites its neighbours' memory from two on (2026-12-18). */
import { test, expect, describe } from 'bun:test'
import OpusScript from 'opusscript'
import { loadOpus } from './opus'

const N = 60
const frame = (f: number, hz: number, ch: number) => {
  const p = new Int16Array(960 * ch)
  for (let i = 0; i < 960; i++) for (let c = 0; c < ch; c++) p[ch * i + c] = 9000 * Math.sin(2 * Math.PI * hz * (f * 960 + i) / 48_000)
  return Buffer.from(p.buffer)
}
const hash = (b: Array<Buffer | Int16Array>) => Bun.hash(Buffer.concat(b.map(x => Buffer.from(x.buffer, x.byteOffset, x.byteLength)))).toString(16)
const opus = await loadOpus()
const encoded = (hz: number, ch: number) => { const e = opus.createEncoder(ch, 96_000); const o = Array.from({ length: N }, (_, f) => e.encode(frame(f, hz, ch))); e.close(); return o }
const decoded = (pkts: Buffer[]) => { const d = opus.createDecoder(); const o = pkts.map(p => d.decode(p)); d.close(); return o }

describe('opus', () => {
  test('one codec alone: byte for byte what opusscript gives', () => {
    const e = new OpusScript(48_000, 2, OpusScript.Application.AUDIO); e.setBitrate(96_000)
    const ref = Array.from({ length: N }, (_, f) => e.encode(frame(f, 220, 2), 960)); e.delete()
    expect(hash(encoded(220, 2))).toBe(hash(ref))
    const d = new OpusScript(48_000, 1, OpusScript.Application.VOIP)
    const pcm = ref.map(p => Buffer.from(d.decode(p))); d.delete()
    expect(hash(decoded(ref))).toBe(hash(pcm))
  })
  for (const n of [2, 8, 24]) test(`${n} decoders and 2 encoders at once, opened and closed out of order: each as if alone`, () => {
    const speech = encoded(310, 1), want = hash(decoded(speech)), w1 = hash(encoded(220, 2)), w2 = hash(encoded(880, 2))
    const early = Array.from({ length: n }, () => opus.createDecoder())
    const e1 = opus.createEncoder(2, 96_000)
    const ds = Array.from({ length: n }, () => opus.createDecoder())
    for (const d of early) { d.decode(speech[0]!); d.close() }
    const e2 = opus.createEncoder(2, 96_000)
    const o1: Buffer[] = [], o2: Buffer[] = [], got: Int16Array[][] = ds.map(() => [])
    for (let f = 0; f < N; f++) { ds.forEach((d, i) => got[i]!.push(d.decode(speech[f]!))); o1.push(e1.encode(frame(f, 220, 2))); o2.push(e2.encode(frame(f, 880, 2))) }
    expect(got.filter(g => hash(g) !== want).length).toBe(0)
    expect([hash(o1), hash(o2)]).toEqual([w1, w2])
    for (const x of [...ds, e1, e2]) { x.close(); x.close() }
  })
  test('a packet that is not Opus throws, and the codecs go on', () => {
    const d = opus.createDecoder(), speech = encoded(310, 1)
    expect(() => d.decode(Buffer.alloc(5000))).toThrow()
    try { d.decode(Buffer.from([0xff, 0xff, 0xff])) } catch {}
    expect(hash(decoded(speech))).toBe(hash(decoded(speech)))
    expect(d.decode(speech[0]!).length).toBe(960)
    d.close()
  })
})
