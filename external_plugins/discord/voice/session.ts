/**
 * One voice connection (one per guild): join + notice, listening, delivery, speaking, barge-in, auto-leave.
 *
 * THE ORDER ON JOIN IS THE CONSENT RULE (plan §2.2): connection Ready → resolve who is present → POST THE
 * NOTICE → only then `listening = true`. Before that the speaking handler returns at its first line, so
 * no stream is ever subscribed. A failed notice post makes the bot leave. A late joiner is not subscribed
 * until their own one-line notice has posted.
 *
 * The speaking 'start' handler is synchronous up to subscribe(): the library emits 'start' and then looks
 * up the subscription for the very same packet, so any await before subscribe() clips the first word —
 * usually the bot's name.
 */

import { createReadStream } from 'fs'
import { basename } from 'path'
import type { Readable } from 'stream'
import { OggOpusWriter } from './ogg'
import { matchName, defaultVoiceNames } from './names'
import { classifyTranscript, stripTtsTags, synthesizeStream, transcribe, validateStyle, type FetchLike, type TtsStream } from './gemini'
import { playArgs, ttsArgs, transcode, clampVolume, type Transcode } from './ffmpeg'
import { checkPlayPath, fetchPlayUrl } from './media'
import { chunkForTts, estimateSpeechSeconds, MAX_SPEAK_CHARS } from './text'
import { DeliveryPlanner, FOLLOWUP_MS, type DeliveryGroup, type Fragment } from './planner'
import { resolveVoicePolicy, voiceSpeakerAllowed, type VoicePolicy } from './access'
import type { VoiceConfig } from './config'
import type { QaLog } from './qa'
import type { VoiceIdAllocator } from './ids'
import type { DiscordSide, VConn, VoiceLib, VPlayer, VReceiveStream, VResource } from './types'

export const SILENCE_MS = 800
export const MIN_UTTERANCE_MS = 400
export const MAX_UTTERANCE_PACKETS = 3000          // 60 s of 20 ms frames
export const BARGE_IN_PACKETS = 20                 // 0.4 s of continuous speech
export const BARGE_RESUME_MS = 1500
export const ALONE_LEAVE_MS = 2 * 60_000
export const IDLE_LEAVE_MS = 30 * 60_000
export const NOTICE_TTL_MS = 24 * 3_600_000
export const LINK_WINDOW_MS = 60_000
export const JOIN_WAIT_MS = 20_000
export const JOIN_RETRY_DELAYS = [5_000, 15_000]   // DAVE handshake fails → retry twice (plan §2.8)
export const TICK_MS = 10_000
export const TTS_STREAM_CHUNK_CHARS = 600

export type SttJob = {
  id: string
  userId: string
  audio: Buffer
  run(): Promise<void>
  drop(): void
}

export type SessionCtx = {
  config: VoiceConfig
  lib: VoiceLib
  discord: DiscordSide
  qa: QaLog
  ids: VoiceIdAllocator
  fetch: FetchLike
  now(): number
  setTimer(fn: () => void, ms: number): unknown
  clearTimer(t: unknown): void
  setRepeat(fn: () => void, ms: number): unknown
  clearRepeat(t: unknown): void
  sleep(ms: number): Promise<void>
  optedOut(userId: string): boolean
  capReached(): boolean
  addUsage(ms: number): void
  enqueueStt(job: SttJob): void
  uttId(): string
  respId(): string
  noticeShown: Map<string, number>
  /** Delivery health: quota alarm, logged out, and what the turn observer knows. */
  deliveryHealth(): Record<string, unknown>
  voiceEvent(channelId: string, kind: string, text: string): void
  onEnded(s: VoiceSession, reason: string): void
  persist(): void
  pluginVersion: string
  log(msg: string): void
}

type OpenUtt = {
  userId: string
  stream: VReceiveStream
  writer: OggOpusWriter
  startedAt: number
  lastPacketAt: number
  run: number
  preReady: number
  decryptError: string | null
  discard: boolean
  closed: boolean
}

type Unsub = { userId: string; startedAt: number; reason: 'optout' | 'cap'; timer: unknown }

type Delivered = { id: string; userId: string; utteranceEnd: number; at: number; answered: boolean }

type Playback = {
  responseId: string
  tool: string
  t0: number
  ttsMs: number | null
  firstAudioAt: number | null
  playedMs: number
  totalMs: number
  items: number
  finished: number
  interruptedBy: string | null
  answering: string | null
  written: boolean
}

type PlayItem = {
  responseId: string
  kind: 'tts' | 'file' | 'url'
  label: string
  answering: string | null
  input(): Promise<{ data: Buffer | Readable; args: string[] }>
  /** Stop work this item has not finished yet (an in-flight TTS stream). */
  cancel?(): void
  tc?: Transcode
  res?: VResource
  started: boolean
}

export class VoiceSession {
  readonly guildId: string
  readonly channelId: string
  channelName: string
  readonly joinedAt: number
  conn: VConn | null = null
  player: VPlayer
  policy: VoicePolicy
  listening = false
  listenMode: 'addressed' | 'off' = 'off'
  noticeText = ''
  left = false
  lastActivity: number

  private ctx: SessionCtx
  private open = new Map<string, OpenUtt>()
  private unsub = new Map<string, Unsub>()
  private pendingStt = new Map<string, number>()     // userId -> count of utterances in STT
  private sttStart = new Map<string, number>()        // userId -> start of their newest utterance in STT
  private planner: DeliveryPlanner
  private deliveries: Delivered[] = []
  private followup: { userId: string; until: number } | null = null
  private lastAddressed: string | null = null
  private queue: PlayItem[] = []
  private current: PlayItem | null = null
  private playbacks = new Map<string, Playback>()
  private bargePaused: string | null = null
  private bargeTimer: unknown = null
  private tick: unknown = null
  private aloneSince: number | null = null
  private decryptErrors: number[] = []
  private sttFails = 0
  private noise = new Map<string, { recent: boolean[]; lastSttAt: number }>()
  private capNotified = false
  recentStt: number[] = []
  recentFirstAudio: number[] = []
  recentErrors: string[] = []

  constructor(ctx: SessionCtx, info: { guildId: string; channelId: string; name: string }, policy: VoicePolicy) {
    this.ctx = ctx
    this.guildId = info.guildId
    this.channelId = info.channelId
    this.channelName = info.name
    this.policy = policy
    this.joinedAt = ctx.now()
    this.lastActivity = ctx.now()
    this.player = ctx.lib.createPlayer()
    this.player.onIdle(() => this.onPlayerIdle())
    this.player.onPlaying(() => this.onPlayerPlaying())
    this.player.onError(e => this.error('player', e.message))
    this.planner = new DeliveryPlanner({
      now: ctx.now,
      setTimer: ctx.setTimer,
      clearTimer: ctx.clearTimer,
      speakerBusy: (u, since) => {
        const o = this.open.get(u)
        if (o && !o.closed && o.startedAt >= since - 1 && o.startedAt - since < 1200) return true
        const s = this.sttStart.get(u)
        return (this.pendingStt.get(u) ?? 0) > 0 && s !== undefined && s >= since - 1 && s - since < 1200
      },
      dunk: () => ctx.discord.dunk(this.channelId),
      followup: () => this.followup,
      deliver: g => this.deliver(g),
      outcome: (id, o) => { ctx.qa.write('outcome', { id, outcome: o }) },
    })
  }

  // ── names, notice ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Every name the bot answers to here: the channel's voice.names PLUS the bot's real username, display name
   * and server nickname (and their word-boundary splits). Used for both the matcher and the STT name hint;
   * a hint that lists only some names makes the transcriber force speech onto the wrong one.
   */
  names(): string[] {
    const b = this.ctx.discord.botNames(this.guildId)
    const own = [...defaultVoiceNames(b.username, b.displayName), ...(b.guildName ? defaultVoiceNames(b.guildName) : [])]
    const out: string[] = []
    for (const n of [...(this.policy.settings.names ?? []), ...own]) if (!out.some(x => x.toLowerCase() === n.toLowerCase())) out.push(n)
    return out
  }

  private botLabel(): string {
    const b = this.ctx.discord.botNames(this.guildId)
    return b.guildName || b.displayName || b.username
  }

  fullNotice(): string {
    const name = this.botLabel()
    const audio = this.policy.settings.qaAudio ? ` Audio is recorded for ${this.ctx.config.qaAudioDays} days.` : ''
    return `${name} is in this voice channel. Everything said here is transcribed (by Google) and logged for review for ${this.ctx.config.qaDays} days; ` +
      `what's said to ${name} also becomes part of its conversation history.${audio} \`/voice optout\` to be excluded.`
  }

  speakOnlyNotice(): string {
    return `${this.botLabel()} is in this voice channel and can speak; it is not listening.`
  }

  private noticeKey(userId: string): string {
    return `${this.channelId}:${userId}`
  }

  noticeShownTo(userId: string): boolean {
    const t = this.ctx.noticeShown.get(this.noticeKey(userId))
    return t !== undefined && this.ctx.now() - t < NOTICE_TTL_MS
  }

  // ── join ──────────────────────────────────────────────────────────────────────────────────────────

  /** Connect, post the notice, then (only then) listen. Throws with a readable reason; leaves on failure. */
  async start(adapterCreator: unknown, opts: { listen: boolean; reason: string }): Promise<string> {
    let ok = false
    const delays = [0, ...JOIN_RETRY_DELAYS]
    let lastErr = ''
    for (let i = 0; i < delays.length && !ok; i++) {
      if (delays[i]) await this.ctx.sleep(delays[i]!)
      if (this.left) throw new Error('left while joining')
      const conn = this.ctx.lib.join({ guildId: this.guildId, channelId: this.channelId, adapterCreator })
      this.attach(conn)
      this.conn = conn
      ok = await this.ctx.lib.waitStatus(conn, ['ready'], JOIN_WAIT_MS)
      if (!ok) {
        lastErr = `connection not ready after ${JOIN_WAIT_MS / 1000}s (status ${conn.status()})`
        this.error('join', `attempt ${i + 1}: ${lastErr}`)
        // Detach BEFORE destroying: the status handler treats a destroyed CURRENT connection as a reason to
        // leave, which would abort the retries.
        this.conn = null
        try { conn.destroy() } catch {}
      }
    }
    if (!ok) {
      this.ctx.qa.write('session', { guild: this.guildId, channel: this.channelId, reason: 'join_failed', error: lastErr })
      this.left = true
      this.ctx.onEnded(this, 'join_failed')
      throw new Error(`join failed after ${delays.length} attempts: ${lastErr}`)
    }
    this.conn!.attachPlayer(this.player)

    // Who is here. Bot-ness is resolved (users.fetch, cached) before the notice so the notice record and
    // the "alone" check see humans only.
    const present = this.ctx.discord.presentUserIds(this.guildId, this.channelId).filter(u => u !== this.ctx.discord.botUserId())
    const humans: string[] = []
    for (const u of present) { if (!(await this.ctx.discord.isBot(u).catch(() => false))) humans.push(u) }

    this.listenMode = opts.listen ? 'addressed' : 'off'
    this.noticeText = opts.listen ? this.fullNotice() : this.speakOnlyNotice()
    try {
      await this.ctx.discord.postText(this.channelId, this.noticeText)
    } catch (e) {
      const msg = (e as Error).message
      this.error('notice', msg)
      await this.leave('notice_failed', { silent: true })
      throw new Error(`could not post the notice in the channel's text chat (${msg}) — left without listening`)
    }
    const now = this.ctx.now()
    for (const u of humans) this.ctx.noticeShown.set(this.noticeKey(u), now)
    this.ctx.qa.write('session', {
      guild: this.guildId, channel: this.channelId, reason: opts.reason, notice_posted: true, notice: this.noticeText,
      present: humans, listening: this.listenMode, plugin_version: this.ctx.pluginVersion,
      models: { stt: this.ctx.config.sttModel, tts: this.ctx.config.ttsModel, voice: this.ctx.config.ttsVoice },
    })
    // Only now: the notice is up.
    this.listening = opts.listen
    if (this.policy.settings.announce) void this.speak({ text: this.noticeText, internal: true }).catch(() => {})
    this.tick = this.ctx.setRepeat(() => this.onTick(), TICK_MS)
    this.ctx.persist()
    const names = humans.map(u => this.ctx.discord.username(u))
    return `joined <#${this.channelId}>; notice posted; listening: ${this.listenMode}; present: ${names.length ? names.join(', ') : '(nobody else)'}`
  }

  private attach(conn: VConn): void {
    conn.onSpeakingStart(u => this.onSpeakingStart(u))
    conn.onSpeakingEnd(u => this.onSpeakingEnd(u))
    conn.onError(e => this.error('connection', e.message))
    conn.onStatus((to) => {
      if (this.left || conn !== this.conn) return
      if (to === 'disconnected') {
        // Plan §2.8: give it 5 s to start reconnecting on its own, else destroy and report.
        void this.ctx.lib.waitStatus(conn, ['signalling', 'connecting', 'ready'], 5_000).then(back => {
          if (!back && !this.left) void this.leave('connection_lost')
        })
      } else if (to === 'destroyed' && !this.left) {
        void this.leave('connection_destroyed')
      }
    })
  }

  // ── listening ─────────────────────────────────────────────────────────────────────────────────────

  private speakerExcluded(userId: string): boolean {
    return !voiceSpeakerAllowed(this.policy, userId)
  }

  /** SYNCHRONOUS until subscribe(). Do not add an await above it. */
  onSpeakingStart(userId: string): void {
    if (this.bargePaused === userId && this.bargeTimer !== null) { this.ctx.clearTimer(this.bargeTimer); this.bargeTimer = null }
    if (!this.listening || !this.conn || this.left) return
    if (userId === this.ctx.discord.botUserId()) return
    this.lastActivity = this.ctx.now()
    if (this.open.has(userId)) return
    if (this.ctx.optedOut(userId)) { this.trackUnsubscribed(userId, 'optout'); return }
    if (this.ctx.discord.isBotCached(userId) === true) return
    if (!this.noticeShownTo(userId)) return
    if (this.speakerExcluded(userId)) return
    if (this.ctx.capReached()) { this.trackUnsubscribed(userId, 'cap'); this.notifyCap(); return }

    const stream = this.conn.subscribe(userId, SILENCE_MS)
    const now = this.ctx.now()
    const u: OpenUtt = { userId, stream, writer: new OggOpusWriter(), startedAt: now, lastPacketAt: now, run: 0, preReady: 0, decryptError: null, discard: false, closed: false }
    this.open.set(userId, u)
    const conn = this.conn
    stream.on('data', pkt => {
      if (u.closed) return
      // Before the DAVE session is ready the library passes packets through still end-to-end encrypted.
      if (!conn.receiveReady()) { u.preReady++; return }
      if (u.writer.packetCount >= MAX_UTTERANCE_PACKETS) { try { stream.destroy() } catch {} ; return }
      u.writer.push(pkt)
      const t = this.ctx.now()
      if (t - u.lastPacketAt > 200) u.run = 0
      u.run++
      u.lastPacketAt = t
      if (u.run === BARGE_IN_PACKETS) this.maybeBargeIn(userId)
    })
    stream.on('error', e => { u.decryptError = e.message })
    stream.once('end', () => this.closeUtterance(u))
    stream.once('close', () => this.closeUtterance(u))
    // Bot-ness not known yet: resolve in parallel, discard the utterance if it turns out to be a bot.
    if (this.ctx.discord.isBotCached(userId) === undefined) {
      void this.ctx.discord.isBot(userId).then(b => { if (b) { u.discard = true; try { stream.destroy() } catch {} } }).catch(() => {})
    }
  }

  onSpeakingEnd(userId: string): void {
    const un = this.unsub.get(userId)
    if (un) {
      if (un.timer !== null) this.ctx.clearTimer(un.timer)
      un.timer = this.ctx.setTimer(() => this.closeUnsubscribed(userId), SILENCE_MS)
    }
    if (this.bargePaused === userId) {
      if (this.bargeTimer !== null) this.ctx.clearTimer(this.bargeTimer)
      this.bargeTimer = this.ctx.setTimer(() => {
        this.bargeTimer = null
        if (this.bargePaused === userId) { this.bargePaused = null; this.player.unpause() }
      }, BARGE_RESUME_MS)
    }
  }

  /** Someone we don't capture (opted out, or the daily cap) is talking: time it from speaking events only. */
  private trackUnsubscribed(userId: string, reason: 'optout' | 'cap'): void {
    const un = this.unsub.get(userId)
    if (un) { if (un.timer !== null) { this.ctx.clearTimer(un.timer); un.timer = null } return }
    this.unsub.set(userId, { userId, startedAt: this.ctx.now(), reason, timer: null })
  }

  private closeUnsubscribed(userId: string): void {
    const un = this.unsub.get(userId)
    if (!un) return
    this.unsub.delete(userId)
    const end = this.ctx.now() - SILENCE_MS
    const duration = Math.max(0, end - un.startedAt)
    if (un.reason === 'optout') {
      // Opted out: user id, start, length. No transcript, no STT call, no utterance record.
      this.ctx.qa.write('optout', { user_id: userId, channel: this.channelId, start: iso(un.startedAt), duration_ms: duration })
    } else {
      const id = this.ctx.uttId()
      this.ctx.qa.write('utterance', { id, user_id: userId, user: this.ctx.discord.username(userId), channel: this.channelId, start: iso(un.startedAt), end: iso(end), duration_ms: duration, captured: false })
      this.ctx.qa.write('outcome', { id, outcome: 'dropped:cap' })
    }
  }

  /** Opt-out arrived: destroy any open stream for them now (its close records dropped:optout_midway). */
  dropUser(userId: string): void {
    const u = this.open.get(userId)
    if (u) { try { u.stream.destroy() } catch {} ; this.closeUtterance(u) }
  }

  private closeUtterance(u: OpenUtt): void {
    if (u.closed) return
    u.closed = true
    this.open.delete(u.userId)
    if (u.discard) return   // a bot: never recorded, never transcribed
    const end = this.ctx.now()
    const durationMs = u.writer.durationMs
    const start = u.startedAt
    const id = this.ctx.uttId()
    let outcome: string | null = null
    if (this.ctx.optedOut(u.userId)) outcome = 'dropped:optout_midway'
    else if (u.decryptError) outcome = 'dropped:decrypt'
    else if (durationMs < MIN_UTTERANCE_MS) outcome = 'dropped:short'
    else if (this.ctx.capReached()) outcome = 'dropped:cap'
    else if (this.noiseThrottled(u.userId)) outcome = 'dropped:noise'
    const audio = outcome === null ? u.writer.end() : null
    const audioName = audio && this.policy.settings.qaAudio ? this.ctx.qa.saveAudio(id, audio) : null
    const base = { id, user_id: u.userId, user: this.ctx.discord.username(u.userId), channel: this.channelId, start: iso(start), end: iso(end), duration_ms: durationMs }
    // An opted-out speaker leaves only what the plan allows: who, when, how long.
    this.ctx.qa.write('utterance', outcome === 'dropped:optout_midway' ? base : { ...base, audio: audioName, pre_ready_dropped: u.preReady })
    if (outcome !== null) {
      this.ctx.qa.write('outcome', { id, outcome })
      if (outcome === 'dropped:decrypt') this.noteDecryptError(u.decryptError!)
      if (outcome === 'dropped:cap') this.notifyCap()
      this.planner.poke(u.userId)
      return
    }
    this.ctx.addUsage(durationMs)
    this.pendingStt.set(u.userId, (this.pendingStt.get(u.userId) ?? 0) + 1)
    this.sttStart.set(u.userId, start)
    let done = false
    const finish = () => {
      if (done) return
      done = true
      this.pendingStt.set(u.userId, Math.max(0, (this.pendingStt.get(u.userId) ?? 1) - 1))
    }
    this.ctx.enqueueStt({
      id, userId: u.userId, audio: audio!,
      drop: () => {
        finish()
        this.ctx.qa.write('outcome', { id, outcome: 'dropped:optout_midway' })
        this.planner.poke(u.userId)
      },
      run: async () => {
        try { await this.transcribeOne(id, u.userId, start, end, audio!) } finally { finish(); this.planner.poke(u.userId) }
      },
    })
  }

  private noiseThrottled(userId: string): boolean {
    const n = this.noise.get(userId)
    if (!n || n.recent.length < 5) return false
    const bad = n.recent.filter(x => !x).length / n.recent.length
    if (bad <= 0.8) return false
    if (this.ctx.now() - n.lastSttAt < 30_000) return true
    return false
  }

  private noteNoise(userId: string, speech: boolean): void {
    const n = this.noise.get(userId) ?? { recent: [], lastSttAt: 0 }
    n.recent.push(speech)
    if (n.recent.length > 10) n.recent.shift()
    n.lastSttAt = this.ctx.now()
    this.noise.set(userId, n)
  }

  private async transcribeOne(id: string, userId: string, start: number, end: number, audio: Buffer): Promise<void> {
    let text: string, ms: number
    try {
      const r = await transcribe({ fetch: this.ctx.fetch, keyFile: this.ctx.config.keyFile, model: this.ctx.config.sttModel, audio, botNames: this.names() })
      text = r.text; ms = r.ms
      this.sttFails = 0
    } catch (e) {
      if (this.ctx.optedOut(userId)) { this.ctx.qa.write('outcome', { id, outcome: 'dropped:optout_midway' }); return }
      this.ctx.qa.write('outcome', { id, outcome: 'dropped:stt_error' })
      this.error('stt', (e as Error).message)
      if (++this.sttFails === 3) this.ctx.voiceEvent(this.channelId, 'stt_failing', `speech-to-text failed 3 times in a row in <#${this.channelId}> (${(e as Error).message})`)
      return
    }
    // Opted out while this was in flight: ignore the result entirely — no transcript is written.
    if (this.ctx.optedOut(userId)) { this.ctx.qa.write('outcome', { id, outcome: 'dropped:optout_midway' }); return }
    this.recentStt.push(ms); if (this.recentStt.length > 50) this.recentStt.shift()
    const cls = classifyTranscript(text)
    const m = matchName(text, this.names())
    const fu = this.followup
    const followup = m.verdict !== 'addressed' && fu !== null && fu.userId === userId && start <= fu.until
    this.ctx.qa.write('transcript', {
      id, text, stt_ms: ms,
      addressed: m.verdict === 'addressed' ? `name:${m.name}:${m.score}` : followup ? 'followup' : 'none',
      near_miss: m.verdict === 'near_miss' ? { window: m.window, name: m.name, score: m.score } : null,
      match_at: m.at, words: m.words,
    })
    this.noteNoise(userId, cls === 'ok')
    if (cls !== 'ok') {
      this.ctx.qa.write('outcome', { id, outcome: `dropped:${cls === 'empty' ? 'noise' : cls}` })
      return
    }
    const f: Fragment = { id, userId, user: this.ctx.discord.username(userId), start, end, text, nameMatched: m.verdict === 'addressed' }
    this.planner.add(f)
  }

  private async deliver(g: DeliveryGroup): Promise<boolean> {
    const msgId = this.ctx.ids.next(this.channelId)
    const first = g.fragments[0]!, last = g.fragments[g.fragments.length - 1]!
    const content = g.fragments.map(f => f.text).join(' ')
    const meta: Record<string, string> = {
      chat_id: this.channelId, message_id: msgId, user: g.user, user_id: g.userId,
      ts: iso(first.start), voice: '1', duration_ms: String(Math.round(last.end - first.start)),
    }
    // Written BEFORE the send: if delivery hangs or the process dies, the record of the attempt survives.
    this.ctx.qa.write('delivery', {
      delivery_id: msgId, utterance_ids: g.fragments.map(f => f.id), addressed_by: g.addressedBy,
      content, meta, ...this.ctx.deliveryHealth(),
    })
    this.deliveries.push({ id: msgId, userId: g.userId, utteranceEnd: last.end, at: this.ctx.now(), answered: false })
    if (this.deliveries.length > 200) this.deliveries.shift()
    this.lastAddressed = g.userId
    return this.ctx.discord.notify(content, meta)
  }

  // ── responses and playback ────────────────────────────────────────────────────────────────────────

  /** Record a response for QA and link it to the delivery it answers (explicit, else the oldest unanswered in 60 s). */
  noteResponse(r: { tool: string; text?: string; file?: string; inReplyTo?: string | null; channel?: string }): { responseId: string; toUserId: string | null } {
    const now = this.ctx.now()
    let ref: Delivered | undefined
    let linked: 'explicit' | 'inferred' | null = null
    if (r.inReplyTo) {
      ref = this.deliveries.find(d => d.id === r.inReplyTo)
      linked = 'explicit'
    } else {
      ref = this.deliveries.find(d => !d.answered && now - d.at <= LINK_WINDOW_MS)
      if (ref) linked = 'inferred'
    }
    if (ref) ref.answered = true
    const responseId = this.ctx.respId()
    this.ctx.qa.write('response', {
      response_id: responseId, tool: r.tool, text: r.text ?? null, file: r.file ?? null,
      in_reply_to: ref?.id ?? r.inReplyTo ?? null, linked, channel: r.channel ?? this.channelId,
      ms_from_utterance_end: ref ? Math.round(now - ref.utteranceEnd) : null,
    })
    this.lastActivity = now
    return { responseId, toUserId: ref?.userId ?? null }
  }

  async speak(a: { text: string; style?: string; voice?: string; interrupt?: boolean; toUserId?: string; inReplyTo?: string; internal?: boolean }): Promise<string> {
    if (!this.conn || this.left) throw new Error('not connected')
    const text = String(a.text ?? '').trim()
    if (!text) throw new Error('text is required')
    if (text.length > MAX_SPEAK_CHARS) throw new Error(`text too long (${text.length} > ${MAX_SPEAK_CHARS}); put long things in text chat`)
    // Fail fast on a style that is really a paragraph of direction: the TTS models read such text aloud.
    const style = validateStyle(a.style ?? this.ctx.config.ttsStyle)
    // Streaming makes the first audio fast whatever the length, so chunks only bound one request's size.
    const chunks = chunkForTts(text, TTS_STREAM_CHUNK_CHARS, TTS_STREAM_CHUNK_CHARS)
    const resp = a.internal ? { responseId: this.ctx.respId(), toUserId: null } : this.noteResponse({ tool: 'voice_speak', text, inReplyTo: a.inReplyTo ?? null })
    const answering = a.internal ? null : a.toUserId ?? resp.toUserId ?? this.lastAddressed
    if (a.interrupt) this.stop('interrupt')
    // The mirror carries what was SAID: the performance tags are stripped from the chat copy only.
    const spoken = stripTtsTags(text)
    let mirrored = false
    if (this.policy.settings.mirror && !a.internal) {
      try { await this.ctx.discord.postText(this.channelId, `🔊 ${spoken}`); mirrored = true } catch (e) { this.error('mirror', (e as Error).message) }
    }
    const voice = a.voice?.trim() || this.ctx.config.ttsVoice
    const synth = (t: string) => synthesizeStream({ fetch: this.ctx.fetch, keyFile: this.ctx.config.keyFile, model: this.ctx.config.ttsModel, voice, text: t, style })
    const t0 = this.ctx.now()
    let first: TtsStream
    try {
      first = await synth(chunks[0]!)
    } catch (e) {
      const msg = (e as Error).message
      this.error('tts', msg)
      if (!mirrored && !a.internal) { try { await this.ctx.discord.postText(this.channelId, spoken) } catch {} }
      throw new Error(`TTS failed (${msg}); ${mirrored ? 'the text is already in the channel' : 'posted the text in the channel instead'}`)
    }
    const pb: Playback = {
      responseId: resp.responseId, tool: a.internal ? 'notice' : 'voice_speak', t0, ttsMs: first.firstAudioMs, firstAudioAt: null,
      playedMs: 0, totalMs: 0, items: chunks.length, finished: 0, interruptedBy: null, answering, written: false,
    }
    this.playbacks.set(resp.responseId, pb)
    const count = (s: TtsStream) => {
      s.done.then(d => { pb.totalMs += (d.bytes / 2 / s.rate) * 1000 }, e => this.error('tts', (e as Error).message))
    }
    count(first)
    // Later chunks are requested one at a time, each once the previous one has finished DOWNLOADING (not
    // playing), and not at all once the answer has been stopped or interrupted.
    let cancelled = false
    const streams: TtsStream[] = [first]
    let prevDone: Promise<unknown> = first.done.catch(() => {})
    chunks.forEach((c, i) => {
      let ready: Promise<TtsStream>
      if (i === 0) ready = Promise.resolve(first)
      else {
        ready = prevDone.then(() => {
          if (cancelled || pb.written) throw new Error('cancelled')
          return synth(c).then(st => { streams.push(st); count(st); return st })
        })
        prevDone = ready.then(st => st.done).catch(() => {})
        ready.catch(e => { if ((e as Error).message !== 'cancelled') this.error('tts', `chunk ${i + 1}/${chunks.length}: ${(e as Error).message}`) })
      }
      this.queue.push({
        responseId: resp.responseId, kind: 'tts', label: `tts ${i + 1}/${chunks.length}`, answering, started: false,
        input: async () => { const st = await ready; return { data: st.pcm, args: ttsArgs(st.rate) } },
        cancel: () => { cancelled = true; for (const st of streams) st.abort() },
      })
    })
    if (answering) this.followup = { userId: answering, until: Infinity }
    this.pump()
    return `queued ${chunks.length} chunk${chunks.length === 1 ? '' : 's'}, ~${estimateSpeechSeconds(spoken)} s, first audio ${first.firstAudioMs} ms${mirrored ? '; mirrored' : ''}`
  }

  async play(a: { path?: string; url?: string; volume?: number; interrupt?: boolean; inReplyTo?: string }): Promise<string> {
    if (!this.conn || this.left) throw new Error('not connected')
    const hasPath = typeof a.path === 'string' && a.path !== ''
    const hasUrl = typeof a.url === 'string' && a.url !== ''
    if (hasPath === hasUrl) throw new Error('pass exactly one of path or url')
    const volume = clampVolume(a.volume)
    let item: Omit<PlayItem, 'responseId' | 'answering'>
    let label: string
    if (hasPath) {
      const { real } = checkPlayPath(a.path!, this.ctx.config.mediaRoots, p => this.ctx.discord.assertSendable(p))
      label = basename(real)
      item = { kind: 'file', label, started: false, input: async () => ({ data: createReadStream(real), args: playArgs(volume) }) }
    } else {
      // Fetched now, so a refusal (scheme, private address, size) comes back as this call's error.
      const fetched = await fetchPlayUrl(a.url!)
      const u = new URL(fetched.finalUrl)
      label = `${u.host}${u.pathname}`
      item = { kind: 'url', label, started: false, input: async () => ({ data: fetched.stream, args: playArgs(volume) }) }
    }
    const resp = this.noteResponse({ tool: 'voice_play', file: label, inReplyTo: a.inReplyTo ?? null })
    if (a.interrupt) this.stop('interrupt')
    this.playbacks.set(resp.responseId, {
      responseId: resp.responseId, tool: 'voice_play', t0: this.ctx.now(), ttsMs: null, firstAudioAt: null,
      playedMs: 0, totalMs: 0, items: 1, finished: 0, interruptedBy: null, answering: resp.toUserId ?? this.lastAddressed, written: false,
    })
    this.queue.push({ ...item, responseId: resp.responseId, answering: resp.toUserId ?? this.lastAddressed })
    this.pump()
    return `queued ${label}, length unknown until played (capped at 10 min)${this.queue.length > 1 ? `; ${this.queue.length - 1} ahead of it` : ''}`
  }

  /** Stop playback and clear the queue. Returns how many queued items were dropped. */
  stop(reason: string): number {
    const cleared = this.queue.length
    for (const it of this.queue) this.finishItem(it, reason)
    this.queue = []
    if (this.bargePaused) { this.bargePaused = null; if (this.bargeTimer !== null) { this.ctx.clearTimer(this.bargeTimer); this.bargeTimer = null } }
    const c = this.current
    if (c) {
      const pb = this.playbacks.get(c.responseId)
      if (pb && !pb.interruptedBy) pb.interruptedBy = reason
      // The library emits Idle synchronously from stop() when something was playing or buffering, and
      // onPlayerIdle finishes the item. An item still being prepared (player already idle) gets no event:
      // finish it here.
      this.player.stop()
      if (this.current === c) { this.current = null; this.finishItem(c, reason) }
    }
    return cleared
  }

  queueInfo(): { current: string | null; queued: number } {
    return { current: this.current ? `${this.current.kind}: ${this.current.label}` : null, queued: this.queue.length }
  }

  private pump(): void {
    if (this.current || this.queue.length === 0 || !this.conn || this.left) return
    const item = this.queue.shift()!
    this.current = item
    void (async () => {
      try {
        const { data, args } = await item.input()
        if (this.current !== item) return   // stopped while preparing
        if (Buffer.isBuffer(data) && data.length === 0) throw new Error('nothing to play')
        item.tc = transcode(this.ctx.config.ffmpegPath, args, data)
        item.tc.done.catch(e => this.error('ffmpeg', (e as Error).message))
        item.res = this.player.play(item.tc.stdout)
      } catch (e) {
        this.error(item.kind === 'tts' ? 'tts' : 'play', (e as Error).message)
        if (this.current === item) { this.current = null; this.finishItem(item, null); this.pump() }
      }
    })()
  }

  private onPlayerPlaying(): void {
    const item = this.current
    if (!item || item.started) return
    item.started = true
    this.lastActivity = this.ctx.now()
    const pb = this.playbacks.get(item.responseId)
    if (pb && pb.firstAudioAt === null) {
      pb.firstAudioAt = this.ctx.now()
      this.recentFirstAudio.push(pb.firstAudioAt - pb.t0); if (this.recentFirstAudio.length > 50) this.recentFirstAudio.shift()
    }
    if (item.answering) this.followup = { userId: item.answering, until: Infinity }
  }

  private onPlayerIdle(): void {
    const item = this.current
    if (!item) return
    if (this.player.status() !== 'idle') return
    this.current = null
    this.finishItem(item, null)
    this.pump()
  }

  private finishItem(item: PlayItem, interruptedBy: string | null): void {
    try { item.tc?.kill() } catch {}
    if (interruptedBy) { try { item.cancel?.() } catch {} }
    const pb = this.playbacks.get(item.responseId)
    if (!pb || pb.written) return
    pb.playedMs += item.res ? Math.round(item.res.playbackMs()) : 0
    if (interruptedBy && !pb.interruptedBy) pb.interruptedBy = interruptedBy
    pb.finished++
    if (pb.finished < pb.items) return
    pb.written = true
    this.playbacks.delete(item.responseId)
    this.ctx.qa.write('playback', {
      response_id: pb.responseId, tool: pb.tool, tts_ms: pb.ttsMs,
      first_audio_ms: pb.firstAudioAt === null ? null : Math.round(pb.firstAudioAt - pb.t0),
      played_ms: pb.playedMs, total_ms: pb.tool === 'voice_play' ? pb.playedMs : Math.round(pb.totalMs),
      interrupted_by: pb.interruptedBy,
    })
    // The person being answered gets the follow-up window from the END of this answer.
    if (pb.answering && this.followup?.userId === pb.answering) this.followup = { userId: pb.answering, until: this.ctx.now() + FOLLOWUP_MS }
  }

  /** Only the person being answered can barge in, after 0.4 s of continuous speech (plan §2.5). */
  private maybeBargeIn(userId: string): void {
    if (this.policy.settings.bargeIn !== 'answered') return
    const cur = this.current
    if (!cur || cur.answering !== userId) return
    const st = this.player.status()
    if (st !== 'playing' && st !== 'buffering') return
    const pb = this.playbacks.get(cur.responseId)
    if (cur.kind === 'tts') {
      if (pb) pb.interruptedBy = userId
      const rest = this.queue.filter(q => q.responseId === cur.responseId)
      this.queue = this.queue.filter(q => q.responseId !== cur.responseId)
      for (const it of rest) this.finishItem(it, userId)
      this.player.stop()
    } else {
      this.bargePaused = userId
      if (pb && !pb.interruptedBy) pb.interruptedBy = `${userId} (paused)`
      this.player.pause()
    }
  }

  // ── health, auto-leave ────────────────────────────────────────────────────────────────────────────

  private error(component: string, message: string): void {
    this.ctx.qa.write('error', { component, channel: this.channelId, code: message.slice(0, 300) })
    this.recentErrors.push(`${new Date(this.ctx.now()).toISOString()} ${component}: ${message.slice(0, 160)}`)
    if (this.recentErrors.length > 10) this.recentErrors.shift()
    this.ctx.log(`voice ${component} (${this.channelId}): ${message}`)
  }

  private noteDecryptError(msg: string): void {
    const now = this.ctx.now()
    this.decryptErrors = this.decryptErrors.filter(t => now - t < 60_000)
    this.decryptErrors.push(now)
    this.error('decrypt', msg)
    if (this.decryptErrors.length === 3) this.ctx.voiceEvent(this.channelId, 'decrypt_errors', `3 utterances lost to decrypt errors in a minute in <#${this.channelId}>`)
  }

  private notifyCap(): void {
    if (this.capNotified) return
    this.capNotified = true
    this.ctx.voiceEvent(this.channelId, 'daily_cap', `daily transcription cap reached (${this.ctx.config.dailyMinutes} min); listening is paused until 00:00 UTC`)
  }

  humansPresent(): string[] {
    const bot = this.ctx.discord.botUserId()
    return this.ctx.discord.presentUserIds(this.guildId, this.channelId).filter(u => u !== bot && this.ctx.discord.isBotCached(u) !== true)
  }

  onTick(): void {
    if (this.left) return
    const now = this.ctx.now()
    const policy = resolveVoicePolicy(this.ctx.discord.loadAccess(), { id: this.channelId, isThread: false, guildId: this.guildId })
    if (!policy) { void this.leave('access_revoked'); return }
    this.policy = policy
    if (this.humansPresent().length === 0) {
      this.aloneSince ??= now
      if (now - this.aloneSince >= ALONE_LEAVE_MS) { void this.leave('alone'); return }
    } else this.aloneSince = null
    if (now - this.lastActivity >= IDLE_LEAVE_MS && !this.current && this.queue.length === 0) { void this.leave('idle'); return }
    if (!this.ctx.capReached()) this.capNotified = false
    // A stream the library never ended (should not happen; the cap is 60 s) is closed here.
    for (const u of [...this.open.values()]) if (now - u.startedAt > 65_000) { try { u.stream.destroy() } catch {} ; this.closeUtterance(u) }
    this.ctx.persist()
  }

  /** A user joined our channel: post their one-line notice; they are not subscribed until it has posted. */
  async onUserJoined(userId: string): Promise<void> {
    if (this.left || !this.listening || userId === this.ctx.discord.botUserId()) return
    this.lastActivity = this.ctx.now()
    if (await this.ctx.discord.isBot(userId).catch(() => false)) return
    if (this.noticeShownTo(userId) || this.ctx.optedOut(userId)) return
    const name = this.botLabel()
    const line = `<@${userId}> heads up: ${name} is listening here — speech is transcribed (by Google) and logged for ${this.ctx.config.qaDays} days; ` +
      `what's said to ${name} joins its conversation history. \`/voice optout\` to be excluded.`
    try {
      await this.ctx.discord.postText(this.channelId, line, [userId])
      this.ctx.noticeShown.set(this.noticeKey(userId), this.ctx.now())
      this.ctx.qa.write('session', { guild: this.guildId, channel: this.channelId, reason: 'late_joiner_notice', present: [userId], notice: line })
    } catch (e) {
      this.error('notice', `late joiner ${userId}: ${(e as Error).message}`)
    }
  }

  async leave(reason: string, opts: { silent?: boolean } = {}): Promise<void> {
    if (this.left) return
    this.left = true
    this.listening = false
    if (this.tick !== null) this.ctx.clearRepeat(this.tick)
    for (const u of [...this.open.values()]) { try { u.stream.destroy() } catch {} ; this.closeUtterance(u) }
    for (const userId of [...this.unsub.keys()]) this.closeUnsubscribed(userId)
    this.stop('leave')
    try { this.conn?.destroy() } catch {}
    this.conn = null
    await this.planner.flushAll()
    this.ctx.qa.write('session', { guild: this.guildId, channel: this.channelId, reason, present: this.humansPresent() })
    if (!opts.silent) this.ctx.onEnded(this, reason)
    else this.ctx.onEnded(this, `${reason}:silent`)
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}
