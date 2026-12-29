/**
 * Is anyone actually speaking? Measured from the audio itself, packet by packet.
 *
 * Discord's "speaking" signal only means packets are arriving. A muted headset, a quiet room on an open mic or
 * a noise suppressor all send packets of near-digital silence, and a speech model handed silence does not
 * answer "nothing": it invents. On the first real call (2026-12-18) 13 s came back as "Tinyclaw, play some country
 * music."; the owner had said nothing and thinks he was muted. No audio of it was kept, but a silent clip sent to
 * the same model invented a sentence every time.
 *
 * So each packet is decoded (opusscript, pure WASM, ~0.1 ms a packet) and its level decides what is kept.
 * 11 of the owner's spoken clips: 280 ms to 14 s of frames above -55 dBFS. Silence, and a near-silent clip: 0 ms.
 */

/** Nothing below this is speech (dBFS, RMS of one packet). Spoken clips peaked at -36 to -28, the near-silent one at -67. */
export const VOICED_DB = -55
/** In a noisy room speech must stand this far above the noise floor… */
export const FLOOR_MARGIN_DB = 8
/** …but the floor never climbs past this, so steady talking is not mistaken for the room. */
export const MAX_FLOOR_DB = -48
/** Where it starts, and as low as it matters: at this floor the fixed VOICED_DB decides. */
export const MIN_FLOOR_DB = VOICED_DB - FLOOR_MARGIN_DB
/** Voiced audio an utterance must contain to be transcribed ("okay" had 280 ms). */
export const MIN_VOICED_MS = 100
/** Silence kept before speech (soft first consonants) and after it, in packets of 20 ms. */
export const PREROLL_PACKETS = 15
export const TAIL_PACKETS = 10

/**
 * Pitch: what a voice has and a keyboard does not. Loudness cannot tell them apart (2026-12-29: of one open mic's
 * 6,633 clips, 3,990 held no word, and typing stood as far above the floor as talking). A voice repeats itself every
 * 2.5 to 14 ms and goes on doing so; a key click does not last long enough to.
 *
 * Measured through Opus at 64 kbit/s on ESC-50 and LibriSpeech, clips that hasPitch() takes for a voice: typing 2 of 40,
 * a minute of it without a pause 1 of 14, mouse 1 of 16, footsteps 0 of 16; speech of 0.6 s 89%, of 1 s 98%, of 2 s 100%;
 * 2 s said in the middle of 20 s of typing 90 to 95%, down to 65% where the keys are as loud as the voice.
 * Whispering has none, so this alone never decides: see knownNoise() in session.ts.
 */
export const MIN_PITCHED_MS = 100
/** In a long clip this share of its sound as well: a minute of typing finds 100 ms somewhere, a sentence said over it has far more. */
export const MIN_PITCHED_SHARE = 0.02
export function hasPitch(pitchedMs: number, voicedMs: number): boolean {
  return pitchedMs >= Math.max(MIN_PITCHED_MS, MIN_PITCHED_SHARE * voicedMs)
}
/** How alike two stretches one period apart must be (1 = the same), and for how many packets on end. */
const PITCH_ALIKE = 0.7, PITCH_RUN = 5
/** A voice glides: from one packet to the next the period changes by no more than this share. */
const PITCH_GLIDE = 0.15
const FRAME = 960, DECIMATE = 6, HOP = FRAME / DECIMATE          // 20 ms at 48 kHz, looked at in 8 kHz
const SPAN = 200, LAG_MIN = 20, LAG_MAX = 119                    // 25 ms compared with itself 2.5 to 15 ms later

/** Adds up how long one speaker's audio had a steady pitch. One per stream; fed every packet, voiced or not. */
export class PitchMeter {
  private readonly buf = new Float32Array(2 * HOP)
  private readonly alike = new Float32Array(LAG_MAX + 1)
  private lag = 0
  private run = 0
  private total = 0

  push(pcm: Int16Array, voiced: boolean): void {
    for (let at = 0; at + FRAME <= pcm.length; at += FRAME) this.frame(pcm, at, voiced)
  }

  /** Milliseconds of steady pitch since the last call. */
  take(): number {
    this.endRun()
    const ms = this.total * 20
    this.total = 0
    return ms
  }

  private endRun(): void {
    if (this.run >= PITCH_RUN) this.total += this.run
    this.run = 0
  }

  private frame(pcm: Int16Array, at: number, voiced: boolean): void {
    const b = this.buf
    b.copyWithin(0, HOP)
    for (let i = 0; i < HOP; i++) {
      let sum = 0
      for (let j = 0; j < DECIMATE; j++) sum += pcm[at + i * DECIMATE + j]!
      b[HOP + i] = sum / DECIMATE
    }
    if (!voiced) { this.endRun(); return }
    this.compare()
    // Whatever repeats after 7 ms repeats after 14 as well: stay with the period there was, or a voice falls apart in octaves.
    let lag = this.run > 0 ? this.peak(this.lag * (1 - PITCH_GLIDE), this.lag * (1 + PITCH_GLIDE)) : 0
    if (lag === 0) { this.endRun(); lag = this.peak(LAG_MIN, LAG_MAX) }
    if (lag > 0) this.run++
    this.lag = lag
  }

  /** How alike the last 25 ms are to themselves one lag later, for every lag a voice could have. */
  private compare(): void {
    const b = this.buf
    let mean = 0
    for (let i = 0; i < b.length; i++) mean += b[i]!
    mean /= b.length
    let here = 0
    for (let i = 0; i < SPAN; i++) here += (b[i]! - mean) ** 2
    for (let lag = LAG_MIN; lag <= LAG_MAX; lag++) {
      let both = 0, there = 0
      for (let i = 0; i < SPAN; i++) { const y = b[i + lag]! - mean; both += (b[i]! - mean) * y; there += y * y }
      this.alike[lag] = both / Math.sqrt(here * there + 1)
    }
  }

  /** The lag between `from` and `to` at which it repeats itself best, or 0 if it does not. */
  private peak(from: number, to: number): number {
    const r = this.alike
    let best = 0
    for (let lag = Math.max(LAG_MIN + 1, Math.ceil(from)); lag <= Math.min(LAG_MAX - 1, to); lag++) {
      if (r[lag]! >= PITCH_ALIKE && r[lag]! > r[lag - 1]! && r[lag]! >= r[lag + 1]! && (best === 0 || r[lag]! > r[best]!)) best = lag
    }
    return best
  }
}

/** Decodes one speaker's Opus packets to mono PCM. Stateful: one per stream. */
export type PacketDecoder = { decode(pkt: Buffer): Int16Array; close(): void }

/** RMS level of a PCM frame in dBFS; digital silence is -96. */
export function pcmDb(a: Int16Array): number {
  if (a.length === 0) return -96
  let sum = 0
  for (let i = 0; i < a.length; i++) sum += a[i]! * a[i]!
  return Math.max(-96, 10 * Math.log10(Math.max(sum / a.length, 1e-9) / (32768 * 32768)))
}

/** Tracks one speaker's noise floor and says whether each packet is voice. */
export class VoiceGate {
  private floor = MIN_FLOOR_DB
  private recent: number[] = []

  push(db: number): boolean {
    // The floor is the quietest 100 ms seen lately: it drops at once and climbs back slowly (a fan switched on).
    this.recent.push(db)
    if (this.recent.length > 5) this.recent.shift()
    const avg = this.recent.reduce((a, b) => a + b, 0) / this.recent.length
    this.floor = this.recent.length === 5 && avg < this.floor ? Math.max(MIN_FLOOR_DB, avg) : Math.min(MAX_FLOOR_DB, this.floor + 0.02)
    return db > Math.max(VOICED_DB, this.floor + FLOOR_MARGIN_DB)
  }
}
