/**
 * Ogg Opus writer for received voice packets (plan §2.3).
 *
 * Discord hands the receiver Opus packets that are already decrypted at both layers (transport, then
 * DAVE), so an utterance can go to the transcriber as Ogg Opus with no decode and no Opus library:
 * wrap each packet in Ogg pages behind an OpusHead and an OpusTags header (RFC 7845).
 *
 * Erasable TypeScript only (no enums, no parameter properties): the Phase 0 spike imports this file
 * under plain Node with type stripping as well as under Bun.
 */

// Ogg's CRC-32: polynomial 0x04c11db7, NOT reflected, initial value 0, no final xor. This is not the
// zlib/PNG CRC (that one is reflected) -- using the common table here produces pages every demuxer
// rejects or, worse, silently resyncs past.
const CRC_TABLE: Uint32Array = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let j = 0; j < 8; j++) r = (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) : (r << 1)
    t[i] = r >>> 0
  }
  return t
})()

export function oggCrc32(buf: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < buf.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]!) & 0xff]!) >>> 0
  }
  return crc >>> 0
}

/** Samples per packet at 48 kHz for Discord's usual 20 ms frames; the real count is read from each packet's TOC. */
export const SAMPLES_PER_PACKET = 960

/**
 * Samples (at 48 kHz) one Opus packet decodes to, from its TOC byte (RFC 6716 §3.1): the config gives the
 * frame size, the code gives the frame count. Falls back to 960 for a packet too short to parse.
 */
export function opusPacketSamples(pkt: Uint8Array): number {
  if (pkt.length < 1) return SAMPLES_PER_PACKET
  const toc = pkt[0]!
  const config = toc >> 3
  let frame: number
  if (config < 12) frame = [480, 960, 1920, 2880][config & 3]!          // SILK: 10/20/40/60 ms
  else if (config < 16) frame = [480, 960][config & 1]!                 // Hybrid: 10/20 ms
  else frame = [120, 240, 480, 960][config & 3]!                         // CELT: 2.5/5/10/20 ms
  const code = toc & 3
  let frames: number
  if (code === 0) frames = 1
  else if (code === 1 || code === 2) frames = 2
  else { if (pkt.length < 2) return SAMPLES_PER_PACKET; frames = pkt[1]! & 0x3f }
  const n = frame * frames
  return n > 0 && n <= 5760 ? n : SAMPLES_PER_PACKET                     // a packet is at most 120 ms
}
const SAMPLE_RATE = 48_000
/** A single page carries at most 255 lacing values; stay well under so one oversize packet still fits. */
const MAX_SEGMENTS_PER_PAGE = 240

const FLAG_CONTINUED = 0x01
const FLAG_BOS = 0x02
const FLAG_EOS = 0x04

export function opusHead(channels = 2, preSkip = 0, inputRate = SAMPLE_RATE): Buffer {
  const b = Buffer.alloc(19)
  b.write('OpusHead', 0, 'ascii')
  b.writeUInt8(1, 8)              // version
  b.writeUInt8(channels, 9)
  b.writeUInt16LE(preSkip, 10)
  b.writeUInt32LE(inputRate, 12)
  b.writeInt16LE(0, 16)           // output gain
  b.writeUInt8(0, 18)             // channel mapping family 0 (mono/stereo)
  return b
}

export function opusTags(vendor = 'claude-channel-discord voice'): Buffer {
  const v = Buffer.from(vendor, 'utf8')
  const b = Buffer.alloc(8 + 4 + v.length + 4)
  b.write('OpusTags', 0, 'ascii')
  b.writeUInt32LE(v.length, 8)
  v.copy(b, 12)
  b.writeUInt32LE(0, 12 + v.length) // no user comments
  return b
}

/** Lacing values for one packet: 255s then the remainder; a multiple of 255 ends with an explicit 0. */
function lacing(len: number): number[] {
  const out: number[] = []
  let n = len
  while (n >= 255) { out.push(255); n -= 255 }
  out.push(n)
  return out
}

export function buildPage(opts: {
  serial: number
  seq: number
  granule: bigint
  flags: number
  packets: Buffer[]
}): Buffer {
  const segs: number[] = []
  for (const p of opts.packets) segs.push(...lacing(p.length))
  if (segs.length > 255) throw new Error(`ogg page would need ${segs.length} lacing values (max 255)`)
  const bodyLen = opts.packets.reduce((n, p) => n + p.length, 0)
  const page = Buffer.alloc(27 + segs.length + bodyLen)
  page.write('OggS', 0, 'ascii')
  page.writeUInt8(0, 4)                    // stream structure version
  page.writeUInt8(opts.flags, 5)
  page.writeBigUInt64LE(opts.granule, 6)
  page.writeUInt32LE(opts.serial >>> 0, 14)
  page.writeUInt32LE(opts.seq >>> 0, 18)
  page.writeUInt32LE(0, 22)                // CRC placeholder: computed over the page with this field zeroed
  page.writeUInt8(segs.length, 26)
  for (let i = 0; i < segs.length; i++) page.writeUInt8(segs[i]!, 27 + i)
  let off = 27 + segs.length
  for (const p of opts.packets) { p.copy(page, off); off += p.length }
  page.writeUInt32LE(oggCrc32(page), 22)
  return page
}

/**
 * Accumulates one utterance's packets and produces a complete Ogg Opus file on end(). Held in memory:
 * an utterance is capped at 60 s (plan §2.3), about 500 KB at Discord's bitrates.
 */
export class OggOpusWriter {
  private readonly serial: number
  private pages: Buffer[] = []
  private pending: Buffer[] = []
  private pendingSegs = 0
  private seq = 0
  private granule = 0n
  private ended = false
  packetCount = 0
  samples = 0

  constructor(serial?: number) {
    this.serial = (serial ?? Math.floor(Math.random() * 0xffffffff)) >>> 0
    this.pages.push(buildPage({ serial: this.serial, seq: this.seq++, granule: 0n, flags: FLAG_BOS, packets: [opusHead()] }))
    this.pages.push(buildPage({ serial: this.serial, seq: this.seq++, granule: 0n, flags: 0, packets: [opusTags()] }))
  }

  /** Milliseconds of audio pushed so far, from each packet's own frame size. */
  get durationMs(): number {
    return Math.round((this.samples * 1000) / SAMPLE_RATE)
  }

  push(packet: Buffer): void {
    if (this.ended) throw new Error('OggOpusWriter: push after end')
    if (packet.length === 0) return
    const n = lacing(packet.length).length
    if (this.pendingSegs + n > MAX_SEGMENTS_PER_PAGE) this.flush(false)
    this.pending.push(packet)
    this.pendingSegs += n
    this.packetCount++
    const samples = opusPacketSamples(packet)
    this.samples += samples
    this.granule += BigInt(samples)
  }

  private flush(last: boolean): void {
    if (this.pending.length === 0 && !last) return
    this.pages.push(buildPage({
      serial: this.serial,
      seq: this.seq++,
      granule: this.granule,
      flags: (last ? FLAG_EOS : 0),
      packets: this.pending,
    }))
    this.pending = []
    this.pendingSegs = 0
  }

  /** Finishes the stream (EOS page) and returns the whole file. */
  end(): Buffer {
    if (!this.ended) {
      this.flush(true)
      this.ended = true
    }
    return Buffer.concat(this.pages)
  }
}

// FLAG_CONTINUED is part of the format; this writer never splits a packet across pages (MAX_SEGMENTS_PER_PAGE
// leaves room for any packet Discord can send, which is < 1275 bytes = 6 lacing values), so it is unused.
export const OGG_FLAGS = { CONTINUED: FLAG_CONTINUED, BOS: FLAG_BOS, EOS: FLAG_EOS } as const

/** Minimal page parser, for tests and the spike: returns each page's header fields, packets and CRC validity. */
export function parseOggPages(buf: Buffer): Array<{ flags: number; granule: bigint; serial: number; seq: number; crcOk: boolean; packets: Buffer[] }> {
  const out: Array<{ flags: number; granule: bigint; serial: number; seq: number; crcOk: boolean; packets: Buffer[] }> = []
  let off = 0
  let carry: Buffer | null = null
  while (off + 27 <= buf.length) {
    if (buf.toString('ascii', off, off + 4) !== 'OggS') throw new Error(`no OggS capture pattern at ${off}`)
    const nseg = buf.readUInt8(off + 26)
    const segs = [...buf.subarray(off + 27, off + 27 + nseg)]
    const bodyLen = segs.reduce((a, b) => a + b, 0)
    const total = 27 + nseg + bodyLen
    const page = Buffer.from(buf.subarray(off, off + total))
    const stored = page.readUInt32LE(22)
    page.writeUInt32LE(0, 22)
    const crcOk = oggCrc32(page) === stored
    const packets: Buffer[] = []
    let p = off + 27 + nseg
    let cur: Buffer[] = carry ? [carry] : []
    carry = null
    for (const s of segs) {
      cur.push(buf.subarray(p, p + s))
      p += s
      if (s < 255) { packets.push(Buffer.concat(cur)); cur = [] }
    }
    if (cur.length) carry = Buffer.concat(cur)
    out.push({
      flags: buf.readUInt8(off + 5),
      granule: buf.readBigUInt64LE(off + 6),
      serial: buf.readUInt32LE(off + 14),
      seq: buf.readUInt32LE(off + 18),
      crcOk,
      packets,
    })
    off += total
  }
  return out
}
