/**
 * ffmpeg transcoding for playback (plan §2.5): everything the bot speaks or plays becomes Ogg Opus here,
 * so @discordjs/voice only has to demux it (prism's pure-JS Ogg demuxer) and no Opus library is needed.
 *
 * ffmpeg reads STDIN ONLY. The plugin opens the file or the URL itself (after its own checks) and pipes
 * the bytes in; `-protocol_whitelist pipe` means a crafted input (an HLS playlist, a concat list, an
 * image2 pattern) cannot make ffmpeg open a file or a URL of its own choosing. Volume is applied here,
 * at transcode time, because inline volume would need an Opus encoder in-process.
 */

import { spawn } from 'child_process'
import { closeSync } from 'fs'
import type { Readable } from 'stream'

/** Hard cap on what one play can last, in seconds. ffprobe cannot always read a duration from a pipe. */
export const MAX_PLAY_SECONDS = 600

export function clampVolume(v: unknown): number {
  const n = typeof v === 'number' ? v : v === undefined || v === null ? 1 : Number(v)
  if (!Number.isFinite(n)) throw new Error(`volume must be a number 0-2, got ${JSON.stringify(v)}`)
  return Math.min(2, Math.max(0, n))
}

// Shared output: Opus in Ogg at 48 kHz stereo, written to stdout. Discord plays 48 kHz stereo Opus.
// -page_duration 20000 + -flush_packets 1: one 20 ms page per packet, flushed at once. The muxer's default
// is ~1 s pages, which for STREAMED TTS held the first audio back by seconds (measured on this box's
// ffmpeg 7.0.2: first audio page at 2.1 s with the default, 130 ms with these, for PCM fed in real time).
const OUT = ['-c:a', 'libopus', '-b:a', '96k', '-ar', '48000', '-ac', '2', '-page_duration', '20000', '-flush_packets', '1', '-f', 'ogg', 'pipe:1']
const HEAD = ['-hide_banner', '-loglevel', 'error', '-nostdin']

// What an untrusted file may be parsed as, and decoded with. The protocol whitelist stops a crafted input
// from opening other URLs; these stop it from reaching the long tail of demuxers and decoders at all.
export const PLAY_FORMATS = 'mp3,ogg,wav,flac,mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,aac,aiff,w64'
export const PLAY_CODECS = 'mp3,mp3float,vorbis,opus,libopus,flac,aac,aac_fixed,alac,' +
  'pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le,pcm_u8,pcm_s16be,pcm_s24be,pcm_s32be,pcm_mulaw,pcm_alaw'
/** After SIGTERM, how long ffmpeg gets before SIGKILL. */
export const KILL_GRACE_MS = 2000

/**
 * Raw PCM from TTS (s16le mono at `rate`) to Ogg Opus. `speed` is the tempo, pitch kept (atempo, 0.5-2): asking the model
 * for it is unreliable: "quick" made the same lines 3% shorter, "very fast" 19% (2026-12-18).
 */
export function ttsArgs(rate: number, volume = 1, speed = 1): string[] {
  if (!Number.isInteger(rate) || rate < 8000 || rate > 96000) throw new Error(`bad PCM rate ${rate}`)
  return [
    ...HEAD,
    '-protocol_whitelist', 'pipe',
    // The format is given, so skip stream analysis: by default it reads up to 5 s of input before encoding
    // anything, which for streamed TTS means waiting for the whole answer.
    '-analyzeduration', '0', '-probesize', '32',
    '-format_whitelist', 's16le', '-codec_whitelist', 'pcm_s16le',
    '-f', 's16le', '-ar', String(rate), '-ac', '1',
    '-i', 'pipe:0',
    '-af', `volume=${clampVolume(volume).toFixed(2)}${speed === 1 ? '' : `,atempo=${Math.min(2, Math.max(0.5, speed)).toFixed(2)}`}`,
    ...OUT,
  ]
}

/**
 * An arbitrary audio file to Ogg Opus. `src: 'fd'` reads a SEEKABLE file descriptor passed as fd 3 (the only
 * way an MP4/M4A with its index at the end can be read: from a pipe ffmpeg cannot seek back to it and
 * produces nothing); `'pipe'` reads stdin.
 */
export function playArgs(volume: number, src: 'pipe' | 'fd' = 'pipe'): string[] {
  return [
    ...HEAD,
    '-protocol_whitelist', src === 'fd' ? 'fd' : 'pipe',
    '-format_whitelist', PLAY_FORMATS,
    '-codec_whitelist', PLAY_CODECS,
    ...(src === 'fd' ? ['-fd', '3', '-i', 'fd:'] : ['-i', 'pipe:0']),
    '-map', '0:a:0',          // first audio stream only: no video, subtitles, data, attachments
    '-vn', '-sn', '-dn',
    '-map_metadata', '-1',
    '-t', String(MAX_PLAY_SECONDS),
    '-af', `volume=${clampVolume(volume).toFixed(2)}`,
    ...OUT,
  ]
}

// `-nostdin` only stops ffmpeg treating stdin as an interactive console; `pipe:0` still reads it.

export type Transcode = {
  /** Ogg Opus bytes. Hand to createAudioResource(…, { inputType: StreamType.OggOpus }). */
  stdout: Readable
  /** Resolves when ffmpeg exits cleanly OR because we killed it; rejects with its stderr otherwise. */
  done: Promise<void>
  /** End stdin, SIGTERM, then SIGKILL after KILL_GRACE_MS. Idempotent. */
  kill(): void
}

/** An open, seekable file descriptor handed to ffmpeg as its fd 3. transcode() closes our copy. */
export type FdInput = { fd: number }

/**
 * Spawn ffmpeg and feed it `input` (a Buffer, a Readable that is piped with backpressure, or an open file
 * descriptor). The input is never a path or URL handed to ffmpeg. ffmpeg gets a minimal environment (PATH).
 *
 * STDIN ALWAYS ENDS: when the input ends, errors, or is closed — including an input that was already
 * destroyed before we got it (a download that died while queued). Otherwise ffmpeg waits on stdin forever,
 * the player waits on ffmpeg forever, and the queue behind it never moves.
 */
export function transcode(ffmpegPath: string, args: string[], input: Buffer | Readable | FdInput): Transcode {
  const isFd = !Buffer.isBuffer(input) && typeof (input as FdInput).fd === 'number'
  const wl = args.indexOf('-protocol_whitelist')
  const okInput = isFd
    ? args.includes('fd:') && args[wl + 1] === 'fd' && args[args.indexOf('-fd') + 1] === '3'
    : args.includes('pipe:0') && args[wl + 1] === 'pipe'
  if (!okInput || wl < 0 || wl > args.indexOf('-i')) {
    if (isFd) { try { closeSync((input as FdInput).fd) } catch {} }
    throw new Error('refusing an ffmpeg invocation that is not stdin-only (or fd-only) with a protocol whitelist')
  }
  const env = { PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin' }
  let proc: ReturnType<typeof spawn>
  try {
    proc = spawn(ffmpegPath, args, { stdio: isFd ? ['pipe', 'pipe', 'pipe', (input as FdInput).fd] : ['pipe', 'pipe', 'pipe'], env })
  } finally {
    // The child has its own copy now (or never started): ours is closed either way.
    if (isFd) { try { closeSync((input as FdInput).fd) } catch {} }
  }
  let stderr = ''
  let killed = false
  let exited = false
  proc.stderr!.on('data', (d: Buffer) => { if (stderr.length < 4000) stderr += d.toString('utf8') })
  // EPIPE on stdin is normal when ffmpeg stops early (`-t`, or the player was stopped): not an error.
  proc.stdin!.on('error', () => {})
  const endStdin = () => { try { proc.stdin!.end() } catch {} }
  // A piped source is destroyed when ffmpeg goes away first (stop, interrupt, the -t cap): pipe() alone would
  // leave it — and its file descriptor — open.
  const src = !Buffer.isBuffer(input) && !isFd ? (input as Readable) : null
  const dropSource = () => { if (src) { try { src.unpipe(proc.stdin!) } catch {} ; try { src.destroy() } catch {} } }
  if (Buffer.isBuffer(input)) proc.stdin!.end(input)
  else if (isFd) endStdin()
  else {
    const r = input as Readable & { errored?: unknown; readableEnded?: boolean }
    if (r.destroyed || r.readableEnded || r.errored) endStdin()
    else {
      r.on('error', endStdin)
      r.on('close', endStdin)
      r.pipe(proc.stdin!)
    }
  }
  const done = new Promise<void>((resolve, reject) => {
    proc.on('error', e => { exited = true; reject(new Error(`ffmpeg failed to start (${ffmpegPath}): ${e.message}`)) })
    proc.on('close', (code, signal) => {
      exited = true
      dropSource()
      // ffmpeg exits 255 on SIGTERM: our own kill is an expected end, not an error to log.
      if (code === 0 || killed) resolve()
      else reject(new Error(`ffmpeg exited ${code ?? signal}: ${stderr.trim().split('\n').slice(0, 3).join(' | ')}`))
    })
  })
  // A rejection nobody awaits must not become an unhandled rejection; callers that care await `done`.
  done.catch(() => {})
  return {
    stdout: proc.stdout!,
    done,
    kill: () => {
      if (killed || exited) return
      killed = true
      // ffmpeg postpones SIGTERM while it is blocked reading an open stdin: end stdin first, then signal,
      // then make sure.
      dropSource()
      endStdin()
      try { proc.kill('SIGTERM') } catch {}
      const t = setTimeout(() => { if (!exited) { try { proc.kill('SIGKILL') } catch {} } }, KILL_GRACE_MS)
      ;(t as { unref?: () => void }).unref?.()
    },
  }
}
