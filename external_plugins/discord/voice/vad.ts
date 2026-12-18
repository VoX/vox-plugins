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
