/**
 * Two tracks, speech and sounds, summed into the one Opus stream a voice connection carries. The bot talks over what it
 * plays, and each track starts and stops on its own.
 *
 * ffmpeg hands each track raw PCM (48 kHz stereo s16le). The Discord player asks for one packet every 20 ms; each time
 * one frame is taken from every track that has one, at that track's volume and speed, they are added (clipped at full scale) and encoded. Between sounds
 * there is no stream at all, so the bot's "speaking" ring goes out as before. Nothing here knows about Discord: the
 * output is a MixOut (adapter.ts).
 */

import { Readable } from 'stream'
import type { FrameEncoder } from './opus'
import { Rack } from './effects'
import { FRAME, PcmReader } from './pcm'
import type { Mix, VPlayer, VResource } from './types'

export const FRAME_MS = 20
/** 20 ms of 48 kHz stereo s16le. */
export const FRAME_BYTES = 3840
/** A track reads ahead this much, then lets ffmpeg wait: a 10 minute song is 115 MB of PCM. */
const READ_AHEAD = 50 * FRAME
const READ_AGAIN = 25 * FRAME
/** A started track that has had nothing to give for this long (5 s) is over: a streamed answer may hiccup, not hang. */
export const MAX_MISSED_FRAMES = 250

/** Where the mixed packets go: one Discord audio player. */
export interface MixOut {
  /** Play this object stream of 20 ms Opus packets, replacing whatever is playing. */
  play(packets: Readable): void
  stop(): void
  /** True while nothing takes the packets (the connection is not ready). */
  waiting(): boolean
  /** The player went idle. */
  onIdle(cb: () => void): void
  onError(cb: (e: Error) => void): void
}

/** `gain`: the volume the last frame ended on; the next one slides from it to `mix.volume`, so a change never clicks. */
type Take = { src: Readable; pcm: PcmReader; rack: Rack; mix: Mix; gain: number; ended: boolean; started: boolean; frames: number; missed: number }

class Track implements VPlayer {
  take: Take | null = null
  private playing: Array<() => void> = []
  private idle: Array<() => void> = []
  private errors: Array<(e: Error) => void> = []
  constructor(private wake: () => void, private waiting: () => boolean) {}

  play(pcm: Readable, mix: Mix = { volume: 1, speed: 1 }): VResource {
    this.drop()
    const t: Take = { src: pcm, pcm: new PcmReader(), rack: new Rack(), mix, gain: mix.volume, ended: false, started: false, frames: 0, missed: 0 }
    this.take = t
    const end = () => {
      if (t.ended) return
      t.ended = true
      if (this.take !== t) return
      if (t.pcm.left() === 0) this.finish(t)
      else this.wake()
    }
    pcm.on('data', (d: Buffer) => {
      if (this.take !== t) return
      t.pcm.push(d)
      if (t.pcm.left() >= READ_AHEAD) pcm.pause()
      if (!t.started) this.wake()
    })
    pcm.on('end', end)
    pcm.on('close', end)
    pcm.on('error', e => { if (this.take === t) this.error(e); end() })
    if (pcm.destroyed || pcm.readableEnded) queueMicrotask(end)   // its events are already gone
    return { playbackMs: () => t.frames * FRAME_MS }
  }

  adjust(mix: Mix): void { if (this.take) this.take.mix = mix }

  stop(): void {
    if (!this.take) return
    this.drop()
    for (const cb of this.idle) cb()
  }

  status(): ReturnType<VPlayer['status']> {
    return !this.take ? 'idle' : !this.take.started ? 'buffering' : this.waiting() ? 'autopaused' : 'playing'
  }
  onPlaying(cb: () => void): void { this.playing.push(cb) }
  onIdle(cb: () => void): void { this.idle.push(cb) }
  onError(cb: (e: Error) => void): void { this.errors.push(cb) }
  error(e: Error): void { for (const cb of this.errors) cb(e) }

  /** Something to mix now, or a started track whose next audio is late. */
  audible(): boolean {
    const t = this.take
    return t !== null && (t.started || t.pcm.ready(t.mix.speed, t.mix.effects?.pitch) || (t.ended && t.pcm.left() > 0))
  }

  /** Add this track's next frame to `acc`. What that sets off (started, over) goes to `after`, to run once the frame is out. */
  mix(acc: Int32Array, frame: Float32Array, after: Array<() => void>): void {
    const t = this.take
    if (!t) return
    const fx = t.mix.effects
    if (!t.pcm.ready(t.mix.speed, fx?.pitch) && !t.ended) {
      if (t.started && ++t.missed >= MAX_MISSED_FRAMES) after.push(() => this.finish(t))
      return
    }
    const real = t.pcm.left() > 0
    if (real) t.pcm.next(t.mix.speed, frame, fx?.pitch)
    else frame.fill(0)
    t.rack.run(frame, fx)
    const g = t.gain, slide = (t.mix.volume - g) / FRAME
    for (let i = 0; i < acc.length; i++) acc[i] = acc[i]! + Math.round(frame[i]! * (g + slide * ((i >> 1) + 1)))
    t.gain = t.mix.volume
    if (real) t.frames++
    t.missed = 0
    if (!t.started) { t.started = true; after.push(() => { if (this.take === t) for (const cb of this.playing) cb() }) }
    if (t.pcm.left() < READ_AGAIN && t.src.isPaused()) t.src.resume()
    if (t.ended && t.pcm.left() === 0 && !t.rack.rings(fx)) after.push(() => this.finish(t))
  }

  private finish(t: Take): void {
    if (this.take === t) this.stop()
  }

  private drop(): void {
    const t = this.take
    this.take = null
    if (!t) return
    try { t.src.destroy() } catch {}
  }
}

export class Mixer {
  readonly speech: Track
  readonly sounds: Track
  private tracks: Track[]
  private stream: Readable | null = null
  private acc = new Int32Array(FRAME_BYTES / 2)
  private frame = new Float32Array(FRAME_BYTES / 2)
  private packet = Buffer.alloc(FRAME_BYTES)
  private closed = false

  constructor(private out: MixOut, private encoder: () => FrameEncoder) {
    const track = () => new Track(() => this.wake(), () => out.waiting())
    this.tracks = [this.speech = track(), this.sounds = track()]
    out.onError(e => { for (const t of this.tracks) if (t.take) t.error(e) })
    // It stopped taking packets by itself (an error on its side): carry on with a fresh stream.
    out.onIdle(() => { if (this.stream) { this.stream = null; this.wake() } })
  }

  close(): void {
    this.closed = true
    for (const t of this.tracks) t.stop()
    const s = this.stream
    this.stream = null
    s?.destroy()
    this.out.stop()
  }

  /** A track has something to say: start the stream unless it is running. */
  private wake(): void {
    if (this.stream || this.closed || !this.tracks.some(t => t.audible())) return
    let enc: FrameEncoder
    try { enc = this.encoder() } catch (e) { this.fail(e as Error); return }
    const s: Readable = new Readable({
      objectMode: true,
      highWaterMark: 1,                     // one packet ahead: what is stopped is gone within 40 ms
      read: () => this.step(s, enc),
      destroy: (e, cb) => { enc.close(); cb(e) },
    })
    this.stream = s
    this.out.play(s)
  }

  private step(s: Readable, enc: FrameEncoder): void {
    if (this.stream !== s || !this.tracks.some(t => t.audible())) {
      if (this.stream === s) this.stream = null
      s.push(null)
      return
    }
    const after: Array<() => void> = []
    this.acc.fill(0)
    for (const t of this.tracks) t.mix(this.acc, this.frame, after)
    const pcm = this.packet
    for (let i = 0; i < this.acc.length; i++) pcm.writeInt16LE(Math.max(-32768, Math.min(32767, this.acc[i]!)), i * 2)
    let pkt: Buffer
    try { pkt = enc.encode(pcm) } catch (e) { this.stream = null; s.push(null); this.fail(e as Error); return }
    s.push(pkt)
    for (const f of after) f()
  }

  /** Nothing can be encoded: every track is over, and says why. */
  private fail(e: Error): void {
    for (const t of this.tracks) if (t.take) { t.error(e); t.stop() }
  }
}
