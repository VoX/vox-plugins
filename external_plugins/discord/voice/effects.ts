/**
 * Effects on a played sound, 20 ms of stereo at a time, each changeable between two frames. Every knob is 0 when off, and a
 * change slides over one frame, so nothing clicks. `pitch` is not here: it belongs to the reader (pcm.ts).
 */

import { FRAME } from './pcm'

/** name -> [lowest, highest, what it does]. All default to 0 = off. */
export const EFFECTS = {
  pitch: [-12, 12, 'semitones; the speed stays'],
  reverb: [0, 1, 'a big room; 0.3 is plenty'],
  echo: [0, 1, 'repeats every 0.35 s'],
  bass: [-1, 1, 'more low end; -1 = none'],
  treble: [-1, 1, 'more (or less) high end'],
  muffle: [0, 1, 'as if from the next room, at 1 deep under water'],
  distort: [0, 1, 'overdriven'],
  spin: [0, 1, 'circles round the listener ("8D")'],
} as const satisfies Record<string, readonly [number, number, string]>
export type EffectName = keyof typeof EFFECTS
export type Effects = Partial<Record<EffectName, number>>
const NAMES = Object.keys(EFFECTS) as EffectName[]

/** What was asked for over what there was; what is 0 is left out. Throws on an unknown name or a value that is no number. */
export function mergeEffects(old: Effects | undefined, asked: unknown): Effects | undefined {
  if (asked === undefined || asked === null) return old
  if (typeof asked !== 'object' || Array.isArray(asked)) throw new Error('effects must be an object, e.g. {"reverb": 0.3}')
  const out: Effects = { ...old }
  for (const [k, v] of Object.entries(asked)) {
    if (!Object.hasOwn(EFFECTS, k)) throw new Error(`no effect called ${JSON.stringify(k)}; there are ${NAMES.join(', ')}`)
    const name = k as EffectName, [lo, hi] = EFFECTS[name]
    if (typeof v !== 'number' || !Number.isFinite(v)) throw new Error(`${k} must be a number ${lo} to ${hi}, got ${JSON.stringify(v)}`)
    out[name] = Math.min(hi, Math.max(lo, v))
    if (out[name] === 0) delete out[name]
  }
  return Object.keys(out).length ? out : undefined
}
export const describeEffects = (e: Effects | undefined): string => NAMES.filter(k => e?.[k]).map(k => `${k} ${e![k]}`).join(', ')

const COMBS = [1617, 1763, 1949, 2097, 2211, 2311], ALLPASS = [605, 480, 371], SPREAD = 25
const ECHO = 16_800, TAIL_FRAMES = 250                 // a tail rings for 5 s at most
/** One Freeverb-style channel. */
class Room {
  private c: Float32Array[]; private a: Float32Array[]; private ci = COMBS.map(() => 0); private ai = ALLPASS.map(() => 0); private lp = COMBS.map(() => 0)
  constructor(off: number) { this.c = COMBS.map(n => new Float32Array(n + off)); this.a = ALLPASS.map(n => new Float32Array(n + off)) }
  step(x: number): number {
    let y = 0
    for (let k = 0; k < 6; k++) {
      const b = this.c[k]!, i = this.ci[k]!, o = b[i]!, f = this.lp[k] = o * .72 + this.lp[k]! * .28
      b[i] = x + f * .87; this.ci[k] = i + 1 === b.length ? 0 : i + 1; y += o
    }
    for (let k = 0; k < 3; k++) { const b = this.a[k]!, i = this.ai[k]!, o = b[i]!; b[i] = y + o * .5; y = o - y * .5; this.ai[k] = i + 1 === b.length ? 0 : i + 1 }
    return y
  }
}

export class Rack {
  private now: Record<string, number> = {}
  private room: [Room, Room] | null = null
  private echo: Float32Array | null = null; private ei = 0
  private low = [0, 0]; private low2 = [0, 0]; private high = [0, 0]; private m1 = [0, 0]; private m2 = [0, 0]; private angle = 0
  /** Frames since the last real audio while a reverb or echo still rings. */
  private rung = 0
  private level = 0

  /** In place. */
  run(x: Float32Array, e: Effects | undefined): void {
    const from = (k: EffectName) => this.now[k] ?? 0, to = (k: EffectName) => e?.[k] ?? 0
    const on = (k: EffectName) => from(k) !== 0 || to(k) !== 0
    const each = (k: EffectName, f: (i: number, v: number) => void) => { const a = from(k), d = (to(k) - a) / FRAME; for (let i = 0; i < FRAME; i++) f(i, a + d * (i + 1)); this.now[k] = to(k) }
    if (on('distort')) each('distort', (i, v) => { const g = 1 + 14 * v; for (let c = 0; c < 2; c++) { const j = i * 2 + c, s = x[j]! / 32768; x[j] = 32768 * (s * (1 - v) + v * .4 * Math.tanh(s * g)) } })
    if (on('bass')) each('bass', (i, v) => { const g = v > 0 ? 2 * v : v, k = v > 0 ? .019 : .045; for (let c = 0; c < 2; c++) { const j = i * 2 + c; this.low[c]! += (x[j]! - this.low[c]!) * k; this.low2[c]! += (x[j]! + this.low[c]! * Math.min(0, g) - this.low2[c]!) * k; x[j] = x[j]! + this.low[c]! * g + this.low2[c]! * Math.min(0, g) } })
    if (on('treble')) each('treble', (i, v) => { const g = v > 0 ? 3 * v : .85 * v; for (let c = 0; c < 2; c++) { const j = i * 2 + c; this.high[c]! += (x[j]! - this.high[c]!) * .33; x[j] = x[j]! + (x[j]! - this.high[c]!) * g } })
    if (on('muffle')) each('muffle', (i, v) => {                                  // 18 kHz down to 350 Hz, twice
      const k = 1 - Math.exp(-2 * Math.PI * 18_000 * (350 / 18_000) ** Math.sqrt(v) / 48_000), w = Math.min(1, v * 20)
      for (let c = 0; c < 2; c++) { const j = i * 2 + c; this.m1[c]! += (x[j]! - this.m1[c]!) * k; this.m2[c]! += (this.m1[c]! - this.m2[c]!) * k; x[j] = x[j]! * (1 - w) + this.m2[c]! * w }
    })
    if (on('spin')) each('spin', (i, v) => {                                      // once round in 8 s
      this.angle = (this.angle + 2 * Math.PI / (8 * 48_000)) % (2 * Math.PI); const p = Math.sin(this.angle) * v, m = (x[i * 2]! + x[i * 2 + 1]!) / 2
      for (let c = 0; c < 2; c++) { const j = i * 2 + c; x[j] = (x[j]! * (1 - v) + m * v) * (1 + (c ? p : -p) * .85) }
    })
    if (on('echo')) {
      const b = this.echo ??= new Float32Array(ECHO * 2)
      each('echo', (i, v) => { for (let c = 0; c < 2; c++) { const j = i * 2 + c, o = b[this.ei]!, s = x[j]!; b[this.ei] = s + o * (.25 + .4 * v); x[j] = s + o * v * .7; this.ei = this.ei + 1 === b.length ? 0 : this.ei + 1 } })
    } else this.echo = null
    if (on('reverb')) {
      const [l, r] = this.room ??= [new Room(0), new Room(SPREAD)]
      each('reverb', (i, v) => { const s = (x[i * 2]! + x[i * 2 + 1]!) * .03, dry = 1 - .45 * v; x[i * 2] = x[i * 2]! * dry + l.step(s) * v * 1.6; x[i * 2 + 1] = x[i * 2 + 1]! * dry + r.step(s) * v * 1.6 })
    } else this.room = null
    let p = 0; for (let i = 0; i < x.length; i += 8) p = Math.max(p, Math.abs(x[i]!)); this.level = p
  }

  /** After the last real frame: whether to go on with silence, because something still rings. */
  rings(e: Effects | undefined): boolean { return Boolean(e?.reverb || e?.echo) && this.level > 30 && ++this.rung <= TAIL_FRAMES }
}
