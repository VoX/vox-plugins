/**
 * Test doubles for the voice session/runtime: a fake @discordjs/voice (connection, receiver, player), a fake
 * Discord side, a mocked Gemini fetch and a manual clock. The fake receiver reproduces the one library
 * behaviour the design depends on: for each packet, speaking 'start' is emitted SYNCHRONOUSLY and the
 * subscription for that same packet is looked up immediately after, so a handler that subscribes late
 * loses the packet.
 */

import { EventEmitter } from 'events'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { Readable } from 'stream'
import { VoiceRuntime } from './runtime'
import { loadVoiceConfig, type VoiceConfig } from './config'
import type { FetchLike } from './gemini'
import type { ConnStatus, DiscordSide, Mix, VConn, VMixer, VoiceLib, VPlayer, VReceiveStream } from './types'
import type { QaRecord } from './qa'
import type { PacketDecoder } from './vad'

export const GUILD = '900000000000000001'
export const VC = '900000000000000002'
export const BOT = '900000000000000099'
export const A = '100000000000000001'
export const B = '100000000000000002'
export const C = '100000000000000003'
export const OTHERBOT = '100000000000000009'
export const FAKE_KEY = 'AIzaFAKE-voice-test-key-9876543210'

export class FakeClock {
  t = Date.parse('2026-12-18T15:00:00Z')
  private q: Array<{ at: number; fn: () => void; id: number; every?: number }> = []
  private id = 0
  now = () => this.t
  setTimer = (fn: () => void, ms: number) => { const id = ++this.id; this.q.push({ at: this.t + ms, fn, id }); return id }
  clearTimer = (h: unknown) => { this.q = this.q.filter(x => x.id !== h) }
  setRepeat = (fn: () => void, ms: number) => { const id = ++this.id; this.q.push({ at: this.t + ms, fn, id, every: ms }); return id }
  clearRepeat = (h: unknown) => { this.q = this.q.filter(x => x.id !== h) }
  sleep = (ms: number) => new Promise<void>(r => { this.setTimer(r, ms) })
  async advance(ms: number): Promise<void> {
    const until = this.t + ms
    for (;;) {
      this.q.sort((a, b) => a.at - b.at)
      const next = this.q[0]
      if (!next || next.at > until) break
      this.t = next.at
      if (next.every) next.at += next.every
      else this.q.shift()
      next.fn()
      await flush()
    }
    this.t = until
    await flush()
  }
}

export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r))
}

export class FakeStream extends EventEmitter implements VReceiveStream {
  destroyed = false
  destroy(): void { if (this.destroyed) return; this.destroyed = true; this.emit('close') }
  finish(): void { if (this.destroyed) return; this.emit('end'); this.destroy() }
}

export class FakeConn implements VConn {
  st: ConnStatus = 'signalling'
  rr = true
  destroyed = false
  subscribeCalls: string[] = []
  subs = new Map<string, FakeStream>()
  private speakingUsers = new Set<string>()
  private statusCbs: Array<(to: ConnStatus, from: ConnStatus, detail?: string) => void> = []
  private startCbs: Array<(u: string) => void> = []
  private endCbs: Array<(u: string) => void> = []
  /** What the library thinks the channel is; a test sets it to simulate a moderator move. */
  ch: string | null = null
  status() { return this.st }
  channelId() { return this.ch }
  onStatus(cb: (to: ConnStatus, from: ConnStatus, detail?: string) => void) { this.statusCbs.push(cb) }
  onError() {}
  onSpeakingStart(cb: (u: string) => void) { this.startCbs.push(cb) }
  onSpeakingEnd(cb: (u: string) => void) { this.endCbs.push(cb) }
  subscribe(userId: string, _silenceMs: number): VReceiveStream {
    this.subscribeCalls.push(userId)
    const ex = this.subs.get(userId)
    if (ex && !ex.destroyed) return ex
    const s = new FakeStream()
    s.once('close', () => { if (this.subs.get(userId) === s) this.subs.delete(userId) })
    this.subs.set(userId, s)
    return s
  }
  receiveReady() { return this.rr }
  mixer: VMixer | null = null
  attachMixer(m: VMixer) { this.mixer = m }
  destroy() { this.destroyed = true; this.setStatus('destroyed') }
  setStatus(s: ConnStatus, detail?: string) { const from = this.st; this.st = s; for (const cb of this.statusCbs) cb(s, from, detail) }
  drop(detail: string) { this.setStatus('disconnected', detail) }
  /** One received packet, exactly as the library orders it: speaking 'start' (sync), then the subscription lookup. */
  packet(userId: string, pkt: Buffer = Buffer.from([0xfc, 0xff, 0xfe, 1, 2, 3])): void {
    if (!this.speakingUsers.has(userId)) { this.speakingUsers.add(userId); for (const cb of this.startCbs) cb(userId) }
    const s = this.subs.get(userId)
    if (s && !s.destroyed) s.emit('data', pkt)
  }
  /** Speaking stops: the speaking map's 'end', then (as AfterSilence would) the stream ends. */
  silence(userId: string, endStream = true): void {
    this.speakingUsers.delete(userId)
    for (const cb of this.endCbs) cb(userId)
    if (endStream) this.subs.get(userId)?.finish()
  }
  talk(userId: string, packets: number): void { for (let i = 0; i < packets; i++) this.packet(userId) }
}

export class FakePlayer implements VPlayer {
  st: ReturnType<VPlayer['status']> = 'idle'
  plays: Readable[] = []
  stops = 0
  played = 0
  private playingCbs: Array<() => void> = []
  private idleCbs: Array<() => void> = []
  mixes: Array<Mix | undefined> = []
  adjust(m: Mix) { this.mixes.push(m) }
  play(pcm: Readable, m?: Mix) { this.mixes.push(m); this.plays.push(pcm); pcm.resume(); this.st = 'buffering'; return { playbackMs: () => this.played } }
  stop() { this.stops++; if (this.st !== 'idle') { this.st = 'idle'; for (const cb of this.idleCbs) cb() } }
  status() { return this.st }
  onPlaying(cb: () => void) { this.playingCbs.push(cb) }
  onIdle(cb: () => void) { this.idleCbs.push(cb) }
  onError() {}
  startPlaying() { this.st = 'playing'; for (const cb of this.playingCbs) cb() }
  finishPlaying(ms = 1000) { this.played = ms; this.st = 'idle'; for (const cb of this.idleCbs) cb() }
}

export class FakeLib implements VoiceLib {
  conns: FakeConn[] = []
  mixers: Array<{ speech: FakePlayer; sounds: FakePlayer; closed: boolean; close(): void }> = []
  readyOnJoin = true
  join(): VConn {
    const c = new FakeConn()
    this.conns.push(c)
    if (this.readyOnJoin) c.st = 'ready'
    return c
  }
  /** null = no level metering (every packet is voice), as the older tests assume. */
  decoder: (() => PacketDecoder) | null = null
  createDecoder(): PacketDecoder | null { return this.decoder ? this.decoder() : null }
  createMixer(): VMixer {
    const m = { speech: new FakePlayer(), sounds: new FakePlayer(), closed: false, close() { m.closed = true } }
    this.mixers.push(m)
    return m
  }
  async waitStatus(conn: VConn, statuses: ConnStatus[]): Promise<boolean> { return statuses.includes(conn.status()) }
  get conn(): FakeConn { return this.conns[this.conns.length - 1]! }
  /** The speech track. */
  get player(): FakePlayer { return this.mixers.at(-1)!.speech }
  get sounds(): FakePlayer { return this.mixers.at(-1)!.sounds }
}

type Deferred = { promise: Promise<void>; resolve(): void; reject(e: Error): void }
export function deferred(): Deferred {
  let resolve!: () => void, reject!: (e: Error) => void
  const promise = new Promise<void>((a, b) => { resolve = a; reject = b })
  return { promise, resolve, reject }
}

export class FakeDiscord implements DiscordSide {
  posts: Array<{ ch: string; text: string; mentions: string[] }> = []
  notifications: Array<{ content: string; meta: Record<string, string> }> = []
  dms: string[] = []
  present: string[] = [A, B]
  bots = new Map<string, boolean>([[A, false], [B, false], [C, false], [OTHERBOT, true], [BOT, true]])
  postGate: Deferred | null = null
  failPost = false
  access: any = { groups: { [VC]: { requireMention: true, allowFrom: [], voice: { enabled: true } } }, guilds: {} }
  dunkEntry: any = null
  onNotify: ((content: string, meta: Record<string, string>) => void) | null = null
  missingPerms: string[] = []
  kind: 'voice' | 'stage' | 'other' = 'voice'
  botUserId() { return BOT }
  names = { username: 'tinyclaw', displayName: null as string | null, guildName: null as string | null }
  botNames() { return this.names }
  async voiceChannel(id: string) { return id === VC ? { id, guildId: GUILD, name: 'General', kind: this.kind, adapterCreator: {}, missingPerms: this.missingPerms } : null }
  audio: Record<string, 'muted' | 'deafened'> = {}
  audioState(_g: string, u: string) { return this.audio[u] ?? null }
  presentUserIds() { return [BOT, ...this.present] }
  async isBot(u: string) { return this.bots.get(u) ?? false }
  isBotCached(u: string) { return this.bots.get(u) }
  username(u: string) { return ({ [A]: 'alice', [B]: 'bob', [C]: 'carol' } as Record<string, string>)[u] ?? u }
  people: { id: string; names: string[] }[] = []
  primed: string[] = []
  knownPeople() { return this.people }
  async primePeople(g: string) { this.primed.push(g) }
  async postText(ch: string, text: string, mentions: string[] = []) {
    if (this.postGate) await this.postGate.promise
    if (this.failPost) throw new Error('Missing Permissions')
    this.posts.push({ ch, text, mentions })
    return `m${this.posts.length}`
  }
  async notify(content: string, meta: Record<string, string>) { this.onNotify?.(content, meta); this.notifications.push({ content, meta }); return true }
  async dmOwner(text: string) { this.dms.push(text); return true }
  ownerId() { return A }
  dunk() { return this.dunkEntry }
  loadAccess() { return this.access }
  health() { return { quota_alarm: false, logged_out: false } }
  assertSendable(p: string) { if (p.includes('/state/')) throw new Error(`refusing to send channel state: ${p}`) }
}

export type GeminiMock = {
  fetch: FetchLike
  sttCalls: number
  ttsCalls: number
  /** Queue of transcripts returned in order; a function lets a test hold a call open. */
  stt: Array<string | (() => Promise<string>)>
  ttsFail: boolean | ((body: any) => boolean)
  /** Set: a stream gives its first half at once and the rest when this settles. */
  ttsHold: Promise<void> | null
  ttsBodies: any[]
  sttPrompts: string[]; sttWords: string[][]
  urls: string[]
  headers: Array<Record<string, string>>
}

export function geminiMock(): GeminiMock {
  const pcm = Buffer.alloc(24000 * 2 / 5)  // 200 ms of silence
  const m: GeminiMock = {
    sttCalls: 0, ttsCalls: 0, stt: [], ttsFail: false, ttsHold: null, ttsBodies: [], sttPrompts: [], sttWords: [], urls: [], headers: [],
    fetch: async (url, init) => {
      m.urls.push(url); m.headers.push(init.headers)
      const body = JSON.parse(init.body)
      if (/transcribe/.test(String(body.model))) {
        // A transcriber (Interactions API, whole answer)
        m.sttCalls++; m.sttWords.push(body.generation_config?.transcription_config?.custom_vocabulary ?? [])
        const next = m.stt.shift() ?? '', text = typeof next === 'function' ? await next() : next
        return { ok: true, status: 200, text: async () => JSON.stringify({ status: 'completed', ...(text ? { steps: [{ type: 'model_output', content: [{ type: 'text', text }] }] } : {}) }) }
      }
      if (url.includes('/interactions')) {
        // Streamed TTS (Interactions API, SSE): two audio deltas.
        m.ttsCalls++
        m.ttsBodies.push(body)
        if (typeof m.ttsFail === 'function' ? m.ttsFail(body) : m.ttsFail) return { ok: false, status: 500, text: async () => 'tts down' }
        const half = pcm.length / 2
        const sse = [pcm.subarray(0, half), pcm.subarray(half)]
          .map(p => `data: ${JSON.stringify({ event_type: 'step.delta', delta: { type: 'audio', data: p.toString('base64') } })}\n\n`).join('')
        const hold = m.ttsHold
        if (hold) {
          const cut = sse.indexOf('\n\n') + 2, enc = new TextEncoder()
          return { ok: true, status: 200, text: async () => sse, body: new ReadableStream({ async start(c) { c.enqueue(enc.encode(sse.slice(0, cut))); await hold; c.enqueue(enc.encode(sse.slice(cut))); c.close() } }) } as any
        }
        return { ok: true, status: 200, text: async () => sse }
      }
      m.sttCalls++
      m.sttPrompts.push(String(body.contents?.[0]?.parts?.[0]?.text ?? ''))
      const next = m.stt.shift() ?? ''
      const text = typeof next === 'function' ? await next() : next
      return { ok: true, status: 200, text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify({ speech: text !== '', text }) }] } }] }) }
    },
  }
  return m
}

export type Harness = {
  rt: VoiceRuntime
  lib: FakeLib
  discord: FakeDiscord
  gem: GeminiMock
  clock: FakeClock
  config: VoiceConfig
  dir: string
  logs: string[]
  dl: { fn: (url: string) => Promise<Buffer> }
  qa(): QaRecord[]
  kinds(kind: string): QaRecord[]
}

export function makeHarness(env: Record<string, string> = {}): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'voice-rt-'))
  const keyFile = join(dir, 'voice.key')
  writeFileSync(keyFile, `GEMINI_API_KEY=${FAKE_KEY}\n`, { mode: 0o600 })
  chmodSync(keyFile, 0o600)
  const media = join(dir, 'media')
  mkdirSync(media)
  const config = loadVoiceConfig({
    DISCORD_VOICE: '1', DISCORD_VOICE_KEY_FILE: keyFile, DISCORD_VOICE_QA_DIR: join(dir, 'qa'),
    DISCORD_VOICE_MEDIA_ROOTS: media, DISCORD_VOICE_MEDIA_ROOTS_ONLY: '1',
    // Pinned: the tests' clock steps were written for these. deliver-all.test.ts covers the shipped defaults.
    DISCORD_VOICE_SILENCE_MS: '800', DISCORD_VOICE_MERGE_MS: '1200', ...env,
  }, { claudeHome: join(dir, 'bot', '.claude'), home: dir })
  const lib = new FakeLib()
  const discord = new FakeDiscord()
  const gem = geminiMock()
  const clock = new FakeClock()
  const logs: string[] = []
  // voice_play URL downloads: tests set dl.fn; nothing ever reaches the network.
  const dl = { fn: async (_url: string): Promise<Buffer> => { throw new Error('no downloads in tests') } }
  let rt: VoiceRuntime
  try {
    rt = new VoiceRuntime({
      config, lib, discord, fetch: gem.fetch, stateDir: join(dir, 'state'), presenceFile: null, pluginVersion: 'test',
      now: clock.now, log: m => logs.push(m), timers: clock,
      downloadUrl: url => dl.fn(url),
    })
  } catch (e) {
    rmSync(dir, { recursive: true, force: true })   // a refused QA dir must not leak the temp dir
    throw e
  }
  return {
    rt, lib, discord, gem, clock, config, dir, logs, dl,
    qa: () => rt.qa.readAll(),
    kinds: (k: string) => rt.qa.readAll().filter(r => r.kind === k),
  }
}
