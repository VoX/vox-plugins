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

/** Raw PCM from TTS (s16le mono at `rate`) to Ogg Opus. */
export function ttsArgs(rate: number, volume = 1): string[] {
  if (!Number.isInteger(rate) || rate < 8000 || rate > 96000) throw new Error(`bad PCM rate ${rate}`)
  return [
    ...HEAD,
    '-protocol_whitelist', 'pipe',
    // The format is given, so skip stream analysis: by default it reads up to 5 s of input before encoding
    // anything, which for streamed TTS means waiting for the whole answer.
    '-analyzeduration', '0', '-probesize', '32',
    '-f', 's16le', '-ar', String(rate), '-ac', '1',
    '-i', 'pipe:0',
    '-af', `volume=${clampVolume(volume).toFixed(2)}`,
    ...OUT,
  ]
}

/** An arbitrary audio file's bytes (any container ffmpeg can probe from a pipe) to Ogg Opus. */
export function playArgs(volume: number): string[] {
  return [
    ...HEAD,
    '-protocol_whitelist', 'pipe',
    '-i', 'pipe:0',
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
  /** Resolves with ffmpeg's exit; rejects with the first lines of its stderr if it failed. */
  done: Promise<void>
  kill(): void
}

/**
 * Spawn ffmpeg and feed it `input` (a Buffer, or a Readable that is piped with backpressure). The input
 * is never a path or URL handed to ffmpeg.
 */
export function transcode(ffmpegPath: string, args: string[], input: Buffer | Readable): Transcode {
  if (!args.includes('pipe:0') || args.indexOf('-protocol_whitelist') < 0 || args.indexOf('-protocol_whitelist') > args.indexOf('-i')) {
    throw new Error('refusing an ffmpeg invocation that is not stdin-only with a protocol whitelist')
  }
  const proc = spawn(ffmpegPath, args, { stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  proc.stderr!.on('data', (d: Buffer) => { if (stderr.length < 4000) stderr += d.toString('utf8') })
  // EPIPE on stdin is normal when ffmpeg stops early (`-t`, or the player was stopped): not an error.
  proc.stdin!.on('error', () => {})
  if (Buffer.isBuffer(input)) proc.stdin!.end(input)
  else {
    input.on('error', () => { try { proc.stdin!.end() } catch {} })
    input.pipe(proc.stdin!)
  }
  const done = new Promise<void>((resolve, reject) => {
    proc.on('error', e => reject(new Error(`ffmpeg failed to start (${ffmpegPath}): ${e.message}`)))
    proc.on('close', (code, signal) => {
      if (code === 0 || signal === 'SIGTERM' || signal === 'SIGKILL') resolve()
      else reject(new Error(`ffmpeg exited ${code ?? signal}: ${stderr.trim().split('\n').slice(0, 3).join(' | ')}`))
    })
  })
  // A rejection nobody awaits must not become an unhandled rejection; callers that care await `done`.
  done.catch(() => {})
  return {
    stdout: proc.stdout!,
    done,
    kill: () => { try { proc.kill('SIGTERM') } catch {} },
  }
}
