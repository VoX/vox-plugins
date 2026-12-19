/**
 * What a mixer track has read ahead, given out 20 ms at a time at any speed, pitch kept. At speed 1 the samples pass
 * through untouched; at any other, each 20 ms is cross-faded from where the last one left off to the place the speed
 * asks for, moved by up to 10 ms so the two waveforms line up (WSOLA). The speed can change between any two frames.
 */

/** Samples per channel in 20 ms at 48 kHz. */
export const FRAME = 960
const SEARCH = 480
const FADE = Float32Array.from({ length: FRAME }, (_, i) => Math.sin(Math.PI / 2 * (i + 0.5) / FRAME) ** 2)

export class PcmReader {
  private wide = new Float32Array(FRAME * 2)
  /** Stretched samples waiting to be resampled (pitch), and how far into them we are. */
  private held = new Float32Array(0)
  private frac = 0

  private mem = Buffer.from(new ArrayBuffer(1 << 16))
  private s = new Int16Array(this.mem.buffer)
  private len = 0                // bytes held
  private base = 0               // the sample number mem starts with
  /** The sample that follows the last one given out. */
  private at = 0
  /** Where the speed says we are: `at`, give or take the search. */
  private pos = 0

  push(d: Buffer): void {
    if (this.len + d.length > this.mem.length) {
      const used = Math.max(0, Math.min(this.at, Math.floor(this.pos) - SEARCH, this.end()) - this.base)
      this.mem.copy(this.mem, 0, used * 4, this.len)
      this.len -= used * 4; this.base += used
      if (this.len + d.length > this.mem.length) {
        const m = Buffer.from(new ArrayBuffer(Math.max(this.mem.length * 2, (this.len + d.length + 3) & ~3)))
        this.mem.copy(m, 0, 0, this.len)
        this.mem = m; this.s = new Int16Array(m.buffer)
      }
    }
    d.copy(this.mem, this.len); this.len += d.length
  }

  private end(): number { return this.base + (this.len >> 2) }
  /** Samples not given out yet. */
  left(): number { return Math.max(0, this.end() - Math.max(this.at, Math.round(this.pos))) }
  /** How many stretched frames 20 ms at this pitch can take, and at what speed each is read. */
  private plan(speed: number, pitch: number): { n: number; v: number; step: number } {
    const step = 2 ** (pitch / 12), need = Math.ceil(this.frac + FRAME * step) + 3
    return { n: Math.max(0, Math.ceil((need - this.held.length / 2) / FRAME)), v: speed / step, step }
  }
  /** 20 ms can be made at this speed and pitch (in semitones). */
  ready(speed: number, pitch = 0): boolean {
    if (pitch === 0 && !this.held.length) return this.can(speed, 0)
    const { n, v } = this.plan(speed, pitch)
    return n === 0 || this.can(v, Math.ceil((n - 1) * FRAME * Math.max(1, v)))
  }
  private can(speed: number, more: number): boolean { return this.end() - more >= (speed === 1 ? this.at : Math.max(this.at, Math.round(this.pos) + SEARCH)) + FRAME }

  /** The next 20 ms, stereo interleaved. Past the end is silence. */
  next(speed: number, out: Float32Array, pitch = 0): void {
    if (pitch === 0 && !this.held.length) { this.stretch(speed, out); return }       // (once used, what is held has to come out)
    const { n, v, step } = this.plan(speed, pitch)
    if (n) { const h = new Float32Array(this.held.length + n * FRAME * 2); h.set(this.held); for (let k = 0; k < n; k++) { this.stretch(v, this.wide); h.set(this.wide, this.held.length + k * FRAME * 2) } this.held = h }
    const h = this.held
    for (let i = 0; i < FRAME; i++) {
      const p = this.frac + i * step, q = Math.floor(p), f = p - q
      for (let c = 0; c < 2; c++) { const j = q * 2 + c, b = h[j]!, d = h[j + 2]!, a = q ? h[j - 2]! : b, e = h[j + 4]!; out[i * 2 + c] = b + .5 * f * (d - a + f * (2 * a - 5 * b + 4 * d - e + f * (3 * (b - d) + e - a))) }
    }
    const to = this.frac + FRAME * step, used = Math.max(0, Math.floor(to) - 1)
    this.held = h.slice(used * 2); this.frac = to - used
  }

  private stretch(speed: number, out: Float32Array): void {
    const { s } = this, end = this.end(), b = this.base
    const from = speed === 1 ? this.at : this.join(Math.round(this.pos))
    for (let i = 0; i < FRAME; i++) {
      const p = this.at + i, q = from + i, w = FADE[i]!
      for (let c = 0; c < 2; c++) {
        const x = p < end ? s[(p - b) * 2 + c]! : 0
        out[i * 2 + c] = p === q ? x : x * (1 - w) + (q < end ? s[(q - b) * 2 + c]! : 0) * w
      }
    }
    this.at = from + FRAME
    this.pos = speed === 1 ? this.at : this.pos + FRAME * speed
  }

  /** Where near `want` the sound best continues what comes next. */
  private join(want: number): number {
    if (Math.max(this.at, want + SEARCH) + FRAME > this.end()) return want     // the last moments: nothing to compare
    const lo = Math.max(-SEARCH, this.base - want)
    let best = 0, top = this.match(want, 8)
    const tryAt = (d: number, step: number) => { if (d < lo || d > SEARCH) return; const m = this.match(want + d, step); if (m > top) { top = m; best = d } }
    for (let d = -SEARCH; d <= SEARCH; d += 4) tryAt(d, 8)
    const coarse = best
    top = this.match(want + best, 2)
    for (let d = coarse - 3; d <= coarse + 3; d++) tryAt(d, 2)
    return want + best
  }

  /** How alike 20 ms from `p` and 20 ms from `at` are (normalised correlation of left + right). */
  private match(p: number, step: number): number {
    const { s } = this, a = (this.at - this.base) * 2, q = (p - this.base) * 2
    let xy = 0, yy = 1
    for (let i = 0; i < FRAME * 2; i += step * 2) {
      const y = s[q + i]! + s[q + i + 1]!
      xy += (s[a + i]! + s[a + i + 1]!) * y; yy += y * y
    }
    return xy / Math.sqrt(yy)
  }
}
