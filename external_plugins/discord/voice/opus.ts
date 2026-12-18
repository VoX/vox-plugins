/**
 * Opus in WASM (opusscript's build), used without opusscript's own JS wrapper. The wrapper turns a byte address into
 * a 16-bit index without halving it, so it reads and writes PCM at TWICE the address it allocated: with two codecs
 * alive (two people talking, or the bot playing while it listens) they overwrite each other and libopus aborts, which
 * ends every codec in the process (2026-12-18). Here the addresses are right and the buffers are big enough.
 *
 * Listening and playback each get a WASM instance of their own: an abort on a packet someone sent cannot stop playback.
 */

import type { PacketDecoder } from './vad'

const RATE = 48_000
const VOIP = 2048, AUDIO = 2049
const SET_BITRATE = 4002
const MAX_FRAME = RATE * 60 / 1000          // 60 ms, the longest an Opus packet from Discord can be (per channel)
const MAX_PACKET = 1276 * 3

type Handler = {
  _encode(pcm: number, bytes: number, out: number, frame: number): number
  _decode(pkt: number, bytes: number, pcm: number): number
  _encoder_ctl(ctl: number, arg: number): number
}
type Native = {
  HEAPU8: Uint8Array
  HEAPU16: Uint16Array
  _malloc(n: number): number
  _free(p: number): void
  OpusScriptHandler: { new(rate: number, channels: number, app: number): Handler; destroy_handler(h: Handler): void }
}

export type FrameEncoder = { encode(pcm: Buffer): Buffer; close(): void }
export type OpusCodecs = { createDecoder(): PacketDecoder; createEncoder(channels: number, bitrate: number): FrameEncoder }

/** The build passes PCM as one 16-bit slot per BYTE, so a frame of n samples takes 4n bytes of its memory. */
function codec(n: Native, channels: number, app: number) {
  const h = new n.OpusScriptHandler(RATE, channels, app)
  const slots = MAX_FRAME * channels * 2
  const pcm = n._malloc(slots * 2), pkt = n._malloc(MAX_PACKET)
  let open = true
  return {
    h, pcm, pkt, slots,
    close: () => { if (!open) return; open = false; try { n.OpusScriptHandler.destroy_handler(h); n._free(pcm); n._free(pkt) } catch {} },
  }
}

/** Two instances: what is received, and what is played. Throws if the build does not load. */
export async function loadOpus(): Promise<OpusCodecs> {
  const build = 'opusscript/build/opusscript_native_wasm.js'
  const make = ((await import(build)) as { default: () => Native }).default
  const rx = make(), tx = make()
  return {
    createDecoder() {
      const c = codec(rx, 1, VOIP)
      return {
        decode(p) {
          if (p.length > MAX_PACKET) throw new Error(`Opus packet of ${p.length} bytes`)
          rx.HEAPU8.set(p, c.pkt)
          const samples = c.h._decode(c.pkt, p.length, c.pcm)
          if (samples < 0) throw new Error(`Opus decode error ${samples}`)
          return new Int16Array(Uint8Array.from(rx.HEAPU16.subarray(c.pcm >> 1, (c.pcm >> 1) + samples * 2)).buffer)
        },
        close: c.close,
      }
    },
    createEncoder(channels, bitrate) {
      const c = codec(tx, channels, AUDIO)
      c.h._encoder_ctl(SET_BITRATE, bitrate)
      return {
        encode(pcm) {
          if (pcm.length > c.slots) throw new Error(`PCM frame of ${pcm.length} bytes`)
          tx.HEAPU16.set(pcm, c.pcm >> 1)
          const len = c.h._encode(c.pcm, pcm.length, c.pkt, pcm.length / 2 / channels)
          if (len < 0) throw new Error(`Opus encode error ${len}`)
          return Buffer.from(tx.HEAPU8.subarray(c.pkt, c.pkt + len))
        },
        close: c.close,
      }
    },
  }
}
