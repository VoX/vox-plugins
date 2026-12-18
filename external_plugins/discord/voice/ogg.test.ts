import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { OggOpusWriter, oggCrc32, parseOggPages, OGG_FLAGS, buildPage, opusPacketSamples } from './ogg'

// External reference throughout: ffmpeg/ffprobe (the plugin's real transcoder) both produce the input
// packets and judge the output. A writer checked only against a parser written beside it would agree
// with itself by construction.
const FFMPEG = process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg'
const FFPROBE = process.env.DISCORD_VOICE_FFPROBE ?? 'ffprobe'

let dir = ''
let refOgg: Buffer
let refPackets: Buffer[] = []

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-ogg-'))
  const ref = join(dir, 'ref.ogg')
  // 2 s of tone as 20 ms Opus frames, stereo 48 kHz: what Discord's clients send.
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-frame_duration', '20', '-b:a', '64k', '-y', ref])
  if (r.status !== 0) throw new Error(`ffmpeg reference encode failed: ${r.stderr}`)
  refOgg = readFileSync(ref)
  const pages = parseOggPages(refOgg)
  // Skip the two header packets (OpusHead, OpusTags); the rest are audio packets.
  refPackets = pages.flatMap(p => p.packets).slice(2)
})
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

function probe(file: string): { duration: number; codec: string; channels: number } {
  const r = spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration:stream=codec_name,channels', '-of', 'json', file], { encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`ffprobe failed: ${r.stderr}`)
  const j = JSON.parse(r.stdout)
  return { duration: Number(j.format.duration), codec: j.streams[0].codec_name, channels: j.streams[0].channels }
}

describe('ogg CRC-32', () => {
  test('matches the CRC ffmpeg stored in every page of a real Ogg file', () => {
    // parseOggPages recomputes each page's CRC with oggCrc32 and compares it to the stored value.
    const pages = parseOggPages(refOgg)
    expect(pages.length).toBeGreaterThan(3)
    expect(pages.every(p => p.crcOk)).toBe(true)
  })
  test('known vector: CRC of "OggS" bytes with the Ogg polynomial (unreflected)', () => {
    // Independent of the table: bitwise reference implementation.
    const bitwise = (buf: Uint8Array) => {
      let crc = 0
      for (const b of buf) {
        crc ^= b << 24
        for (let i = 0; i < 8; i++) crc = (crc & 0x80000000) ? ((crc << 1) ^ 0x04c11db7) : (crc << 1)
        crc >>>= 0
      }
      return crc >>> 0
    }
    const data = Buffer.from('OggS and some more bytes ÿ', 'latin1')
    expect(oggCrc32(data)).toBe(bitwise(data))
    expect(oggCrc32(Buffer.alloc(0))).toBe(0)
  })
})

describe('OggOpusWriter', () => {
  test('re-wrapping real Opus packets yields a file ffprobe reads, with the right duration', () => {
    // 2 s / 20 ms = 100 frames, plus the one extra frame libopus emits to cover its 312-sample pre-skip.
    const n = refPackets.length
    expect(n).toBeGreaterThanOrEqual(100)
    expect(n).toBeLessThanOrEqual(102)
    const w = new OggOpusWriter(1234)
    for (const p of refPackets) w.push(p)
    expect(w.durationMs).toBe(n * 20)
    const file = join(dir, 'out.ogg')
    writeFileSync(file, w.end())
    const info = probe(file)
    expect(info.codec).toBe('opus')
    expect(info.channels).toBe(2)
    expect(Math.abs(info.duration - n * 0.02)).toBeLessThan(0.03)
    // And it DECODES end to end without a single error line.
    const dec = spawnSync(FFMPEG, ['-v', 'error', '-i', file, '-f', 'null', '-'], { encoding: 'utf8' })
    expect(dec.status).toBe(0)
    expect(dec.stderr.trim()).toBe('')
  })

  test('page structure: BOS head, tags, audio pages with increasing granule, EOS last, every CRC valid', () => {
    const w = new OggOpusWriter(99)
    for (const p of refPackets) w.push(p)
    const pages = parseOggPages(w.end())
    expect(pages[0]!.flags & OGG_FLAGS.BOS).toBeTruthy()
    expect(pages[0]!.packets[0]!.subarray(0, 8).toString('ascii')).toBe('OpusHead')
    expect(pages[1]!.packets[0]!.subarray(0, 8).toString('ascii')).toBe('OpusTags')
    expect(pages.at(-1)!.flags & OGG_FLAGS.EOS).toBeTruthy()
    expect(pages.every(p => p.serial === 99)).toBe(true)
    expect(pages.map(p => p.seq)).toEqual(pages.map((_, i) => i))
    expect(pages.every(p => p.crcOk)).toBe(true)
    const granules = pages.slice(2).map(p => Number(p.granule))
    for (let i = 1; i < granules.length; i++) expect(granules[i]!).toBeGreaterThanOrEqual(granules[i - 1]!)
    expect(granules.at(-1)).toBe(refPackets.length * 960)
    // Round trip: the audio packets come back byte for byte.
    expect(pages.slice(2).flatMap(p => p.packets).map(b => b.toString('hex'))).toEqual(refPackets.map(b => b.toString('hex')))
  })

  test('a packet whose length is a multiple of 255 gets the terminating 0 lacing value', () => {
    const pkt = Buffer.alloc(510, 7)
    const page = buildPage({ serial: 1, seq: 0, granule: 0n, flags: 0, packets: [pkt, Buffer.from([1, 2])] })
    const parsed = parseOggPages(page)
    expect(parsed[0]!.packets.map(p => p.length)).toEqual([510, 2])
  })

  test('an empty utterance is still a valid (zero-length) stream', () => {
    const file = join(dir, 'empty.ogg')
    writeFileSync(file, new OggOpusWriter().end())
    const pages = parseOggPages(readFileSync(file))
    expect(pages.length).toBe(3)
    expect(pages.every(p => p.crcOk)).toBe(true)
  })

  test('push after end throws; end is idempotent', () => {
    const w = new OggOpusWriter()
    w.push(refPackets[0]!)
    const a = w.end()
    expect(w.end().equals(a)).toBe(true)
    expect(() => w.push(refPackets[1]!)).toThrow()
  })
})

describe('granule from the TOC byte', () => {
  test('60 ms packets: the re-wrapped file decodes to the same length as the original', () => {
    const f60 = join(dir, 'f60.ogg')
    const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-ac', '2', '-ar', '48000', '-c:a', 'libopus', '-frame_duration', '60', '-b:a', '64k', '-y', f60])
    expect(r.status).toBe(0)
    const pk = parseOggPages(readFileSync(f60)).flatMap(p => p.packets).slice(2)
    expect(pk.every(p => opusPacketSamples(p) === 2880)).toBe(true)
    const w = new OggOpusWriter(5)
    for (const p of pk) w.push(p)
    expect(w.durationMs).toBe(pk.length * 60)
    const out = join(dir, 'f60-rewrapped.ogg')
    writeFileSync(out, w.end())
    const secs = (f: string) => spawnSync(FFMPEG, ['-v', 'error', '-i', f, '-f', 's16le', 'pipe:1'], { maxBuffer: 1 << 26 }).stdout.length / 4 / 48000
    expect(Math.abs(secs(out) - secs(f60))).toBeLessThan(0.07)
  })
  test('TOC table: SILK/hybrid/CELT sizes and frame counts', () => {
    expect(opusPacketSamples(Uint8Array.of(0b11111000))).toBe(960)          // CELT FB 20 ms, 1 frame
    expect(opusPacketSamples(Uint8Array.of(0b11111001))).toBe(1920)         // 2 frames
    expect(opusPacketSamples(Uint8Array.of(0b11111011, 3))).toBe(2880)      // code 3, 3 frames
    expect(opusPacketSamples(Uint8Array.of(0b00011000))).toBe(2880)         // SILK NB 60 ms
    expect(opusPacketSamples(Uint8Array.of(0b01100000))).toBe(480)          // hybrid SWB 10 ms (config 12)
    expect(opusPacketSamples(Uint8Array.of())).toBe(960)
  })
})
