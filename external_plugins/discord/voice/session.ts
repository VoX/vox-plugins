/**
 * One voice connection (one per guild): join + notice, listening, delivery, speaking, barge-in, auto-leave.
 *
 * THE ORDER ON JOIN IS THE CONSENT RULE (plan §2.2): connection Ready → resolve who is present → POST THE
 * NOTICE → only then `listening = true`. Before that the speaking handler returns at its first line, so
 * no stream is ever subscribed. A failed notice post makes the bot leave. A late joiner is not subscribed
 * until their own one-line notice has posted. Only a LISTENING notice counts: the speak-only notice ("it is
 * not listening") is never consent for later listening.
 *
 * WHAT THE NOTICE PROMISED IS SNAPSHOTTED (`consent`): listening, logging (`qa`) and audio recording
 * (`qaAudio`). A policy change that would record MORE takes effect only after a new notice has posted; one
 * that records less takes effect at once.
 *
 * LEAVING IS FINAL: speech still open, held or in STT when the session leaves (voice_leave, revocation,
 * auto-leave) is dropped with `dropped:left` and never reaches Claude.
 *
 * The speaking 'start' handler is synchronous up to subscribe(): the library emits 'start' and then looks
 * up the subscription for the very same packet, so any await before subscribe() clips the first word —
 * usually the bot's name.
 */

import { closeSync, mkdirSync, openSync, unlinkSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import type { Readable } from 'stream'
import { OggOpusWriter } from './ogg'
import { matchName, defaultVoiceNames, validVoiceName, normalizeSpeech } from './names'
import { readVocabulary, wordsFor } from './vocabulary'
import { classifyTranscript, speechPieces, stripTtsTags, synthesizeStream, transcribeWithFallback, validateStyle, TtsAborted, type FetchLike, type TtsStream } from './gemini'
import { playArgs, ttsArgs, transcode, clampSpeed, clampVolume, type Transcode, type FdInput } from './ffmpeg'
import { checkPlayPath, checkPlayUrl, PLAY_DOWNLOAD_DEADLINE_MS } from './media'
import { chunkForTts, estimateSpeechSeconds, MAX_SPEAK_CHARS } from './text'
import { DeliveryPlanner, FOLLOWUP_MS, type DeliveryGroup, type Fragment } from './planner'
import { resolveVoicePolicy, voiceSpeakerAllowed, type VoicePolicy } from './access'
import type { VoiceConfig } from './config'
import type { QaKind, QaLog } from './qa'
import type { VoiceIdAllocator } from './ids'
import { describeEffects, mergeEffects } from './effects'
import type { DiscordSide, Mix, VConn, VMixer, VoiceLib, VPlayer, VReceiveStream, VResource } from './types'
import { MIN_VOICED_MS, PREROLL_PACKETS, PitchMeter, TAIL_PACKETS, VoiceGate, hasPitch, pcmDb, type PacketDecoder } from './vad'

export const MIN_UTTERANCE_MS = 400
export const MAX_UTTERANCE_PACKETS = 3000          // 60 s of 20 ms frames
/** Talking over the bot (config.bargeMs) starts again from zero after this long without speech. */
export const TALKED_OVER_GAP_MS = 1000
/** A leave is reported after this long, so a reconnecting client is not "left" and "joined". */
export const LEAVE_HOLD_MS = 5_000
/** Per person: this many join/leave reports in the window go out at once, then one per PRESENCE_GAP_MS. */
export const PRESENCE_BURST = 4
export const PRESENCE_WINDOW_MS = 10 * 60_000
export const PRESENCE_GAP_MS = 60_000
/** Being talked over is worth mentioning with what they say next, not minutes later. */
export const CUT_OFF_TTL_MS = 60_000
export const NOTICE_TTL_MS = 24 * 3_600_000
/** Notices are re-posted this long before they would lapse, so a long session never silently stops listening. */
export const NOTICE_REFRESH_MS = 30 * 60_000
export const RENOTICE_MIN_GAP_MS = 10 * 60_000
export const LINK_WINDOW_MS = 60_000
/** How long "the last person who addressed the bot" counts as the person being answered. */
export const LAST_ADDRESSED_TTL_MS = 60_000
/** Sentences in a row the first transcriber has to fail at before the assistant is told it is down (the second one hid it). */
const FIRST_STT_FAILS = 5
export const JOIN_WAIT_MS = 20_000
export const JOIN_RETRY_DELAYS = [5_000, 15_000]   // DAVE handshake fails → retry twice (plan §2.8)
export const TICK_MS = 10_000
export const TTS_STREAM_CHUNK_CHARS = 600
/** A connection not Ready for this long (stuck in signalling/connecting) is given up on. */
export const CONN_STUCK_MS = 60_000
/** Playback watchdog: an item that has not started, or makes no progress, for this long is abandoned. */
export const PLAY_START_TIMEOUT_MS = 15_000
export const PLAY_STALL_MS = 10_000
/** The open-mic throttle looks at this person's last results within this long. */
export const NOISE_WINDOW_MS = 2 * 60_000
/** Clips without pitch: how many answers in a row to go by, the share without words that settles it, and how often to ask again. */
export const PITCHLESS_KEPT = 6
export const PITCHLESS_NEEDED = 4
export const PITCHLESS_NOISE_SHARE = 0.75
export const PITCHLESS_ASK_AGAIN_MS = 10 * 60_000
/** Echo: the bot's own voice heard through someone's open mic, within this long after it stopped speaking. */
export const ECHO_TAIL_MS = 1_500
export const ECHO_OVERLAP = 0.6
/** Discord's message limit, for the chat mirror. */
export const MAX_MESSAGE_CHARS = 2000
/** A widening notice that keeps failing is logged at most this often. */
export const WIDEN_ERROR_GAP_MS = 10 * 60_000

/** What a person was told, and when: a notice counts only if it covers what is recorded NOW. */
export type NoticeEntry = { at: number; qa: boolean; qaAudio: boolean; all?: boolean }

export type SttJob = {
  id: string
  userId: string
  session: VoiceSession
  audio: Buffer
  run(): Promise<void>
  drop(outcome: string): void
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
  /** The assistant has chosen not to hear this person for now (voice_ignore). */
  ignored(userId: string): boolean
  capReached(): boolean
  userCapReached(userId: string): boolean
  addUsage(userId: string, ms: number): void
  keyConfigured(): boolean
  /** Download a voice_play URL in full (≤ 25 MB, with a deadline), at the moment it is about to play. */
  downloadUrl(url: string): Promise<Buffer>
  enqueueStt(job: SttJob): void
  uttId(): string
  respId(): string
  /** `${channel}:${user}` → when a LISTENING notice was last shown to them there, and what it said. */
  noticeShown: Map<string, NoticeEntry>
  /** A private (0700) dir for downloaded voice_play files while they play. */
  scratchDir: string
  /** Delivery health: quota alarm, logged out, and what the turn observer knows. */
  deliveryHealth(): Record<string, unknown>
  voiceEvent(channelId: string, kind: string, text: string, who?: { userId: string; user: string; present: number }): void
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
  /** The last packet with VOICE in it: when they actually stopped talking. */
  lastPacketAt: number
  /** Level metering for this stream; null = no decoder, every packet counts as voice. */
  decoder: PacketDecoder | null
  gate: VoiceGate
  /** null = nothing to measure pitch in: no decoder, or a packet it could not read. */
  pitch: PitchMeter | null
  /** Steady pitch in this utterance, known once it is over; null = not measured. */
  pitchedMs: number | null
  /** The stream is open but nobody has spoken since it opened or since the last utterance ended. */
  waiting: boolean
  /** Packets below the voice level since the last voiced one: kept only if speech resumes, or as a short lead-in/tail. */
  quiet: Buffer[]
  voicedMs: number
  /** Earlier utterances already cut from this same stream (a mic that never stops sending). */
  cut: number
  heardPackets: number
  preReady: number
  decryptError: string | null
  discard: boolean
  closed: boolean
  /** Bot-ness still being looked up: the utterance is held until it resolves (unknown = bot). */
  botCheck: Promise<boolean> | null
}

type UnsubReason = 'optout' | 'ignored' | 'cap' | 'user_cap' | 'excluded' | 'no_notice'
type Unsub = { userId: string; startedAt: number; reason: UnsubReason; timer: unknown }

/** told: what the assistant was last told; here: where they are; at: when it was told. */
type Presence = { told: boolean; here: boolean; timer: unknown; at: number[] }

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
  /** What is being said (tags stripped): for the echo guard. */
  text: string | null
  /** Estimated length of the whole spoken answer (TTS only). */
  expectedMs: number | null
}

type PlayItem = {
  responseId: string
  kind: 'tts' | 'file' | 'url'
  label: string
  /** Who may barge in on this item (the person being answered). */
  answering: string | null
  input(): Promise<{ data: Buffer | Readable | FdInput; args: string[] }>
  /** Stop work this item has not finished yet (an in-flight TTS stream). */
  cancel?(): void
  /** TTS: true while this item's stream is still downloading (not yet resolved or failed). */
  pending?(): boolean
  /** Sounds: how it is played. */
  mix?: Mix
  /** Sounds: being made ready while the one before it plays, so it follows without a gap. */
  prep?: Promise<void>
  dropped?: boolean
  tc?: Transcode
  res?: VResource
  started: boolean
  watch?: unknown
}

export type TrackName = 'speech' | 'sounds'
/** One of the mixer's two tracks: what plays on it now and what waits. They never wait for each other. */
type Track = { player: VPlayer; queue: PlayItem[]; current: PlayItem | null }

/** What the posted notice told people. Changes that record more need a new notice first. */
/** What the posted notice covers. `all`: everything said is handed to the assistant, not only what is said to it. */
type Consent = { listen: boolean; qa: boolean; qaAudio: boolean; all: boolean }

const ALWAYS_LOGGED: ReadonlySet<QaKind> = new Set<QaKind>(['session', 'error'])

export class VoiceSession {
  readonly guildId: string
  readonly channelId: string
  channelName: string
  readonly joinedAt: number
  conn: VConn | null = null
  private mixer: VMixer
  private speech: Track
  private sounds: Track
  policy: VoicePolicy
  listening = false
  listenMode: 'addressed' | 'everything' | 'off' = 'off'
  noticeText = ''
  left = false
  lastActivity: number
  consent: Consent = { listen: false, qa: true, qaAudio: false, all: false }

  private ctx: SessionCtx
  /** True until listening starts (joiners are queued for their notice). */
  private starting = true
  /** True only during the connect/retry loop: status events there belong to the retry logic. */
  private connecting = true
  private pendingJoiners = new Set<string>()
  private open = new Map<string, OpenUtt>()
  private unsub = new Map<string, Unsub>()
  /** Utterances of each speaker still in STT, for the planner's merge wait. */
  private inflight = new Map<string, Array<{ start: number; end: number }>>()
  private planner: DeliveryPlanner
  private deliveries: Delivered[] = []
  private presence = new Map<string, Presence>()
  /** Inside stop(): what finishes now was stopped on purpose. */
  private stopping = false
  private cutOff = new Map<string, { at: number; heard: string }>()
  /** Follow-up windows per person being answered: until when (Infinity while their answer plays). */
  private followups = new Map<string, number>()
  private lastAddressed: { userId: string; at: number } | null = null
  private playbacks = new Map<string, Playback>()
  /** How much the person being answered has said over the answer now playing. */
  private talkedOver = { responseId: '', ms: 0, lastAt: 0 }
  private tick: unknown = null
  private aloneSince: number | null = null
  private notReadySince: number | null = null
  private decryptErrors: number[] = []
  private sttFails = 0
  private firstSttFails = 0
  private noise = new Map<string, Array<{ at: number; bad: boolean }>>()
  /** What came back for each person's last clips without pitch. */
  private pitchless = new Map<string, Array<{ at: number; bad: boolean }>>()
  /** What the bot is saying or just said, for the echo guard. */
  private spoken: Array<{ responseId: string; text: string; from: number; to: number | null }> = []
  private widenErrorAt = -Infinity
  private capNotified = false
  private renoticeAt = new Map<string, number>()
  /** Why the connection last left 'ready' (for the event and the log). */
  lastDrop: string | null = null
  private stopGen = 0
  private renoticing = false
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
    this.mixer = ctx.lib.createMixer()
    const track = (player: VPlayer): Track => {
      const t: Track = { player, queue: [], current: null }
      player.onIdle(() => this.onPlayerIdle(t))
      player.onPlaying(() => this.onPlayerPlaying(t))
      player.onError(e => this.error('player', e.message))
      return t
    }
    this.speech = track(this.mixer.speech)
    this.sounds = track(this.mixer.sounds)
    this.planner = new DeliveryPlanner({
      now: ctx.now,
      setTimer: ctx.setTimer,
      clearTimer: ctx.clearTimer,
      mergeMs: ctx.config.mergeMs,
      // The consent, not the setting: nothing unaddressed is delivered before the notice that says so is up.
      everything: () => this.consent.all,
      speakerBusy: (u, from, to) => {
        const lo = from - ctx.config.mergeMs, hi = to + ctx.config.mergeMs
        const o = this.open.get(u)
        // (a mic that is open but silent is not someone about to finish a sentence)
        if (o && !o.closed && !o.waiting && o.startedAt >= lo && o.startedAt <= hi) return true
        return (this.inflight.get(u) ?? []).some(x => x.end >= lo && x.start <= hi)
      },
      dunk: () => ctx.discord.dunk(this.channelId),
      followup: u => this.followupUntil(u),
      deliver: g => this.deliver(g),
      outcome: (id, o, userId) => { this.qa('outcome', { id, user_id: userId, outcome: o }) },
    })
  }

  /** Every QA write goes through here: with `qa: false` only session health and errors are kept. */
  private qa(kind: QaKind, fields: Record<string, unknown>): void {
    if (!this.consent.qa && !ALWAYS_LOGGED.has(kind)) return
    this.ctx.qa.write(kind, { channel: this.channelId, ...fields })
  }

  // ── names, notice ─────────────────────────────────────────────────────────────────────────────────

  /**
   * Every name the bot answers to here: the channel's voice.names PLUS the bot's username and global display
   * name (and their word splits), each validated (≥ 4 characters, not a common word). The SERVER NICKNAME is
   * deliberately not used: anyone who can rename the bot could otherwise set it to a common word and have
   * all chatter delivered. Used for both the matcher and the STT name hint.
   */
  names(p: VoicePolicy = this.policy): string[] {
    const b = this.ctx.discord.botNames(this.guildId)
    const raw = [...(p.settings.names ?? []), ...defaultVoiceNames(b.username, b.displayName)]
    const out: string[] = []
    for (const n of raw) {
      const v = validVoiceName(n)
      if (v && !out.includes(v)) out.push(v)
    }
    return out
  }

  private botLabel(): string {
    const b = this.ctx.discord.botNames(this.guildId)
    return b.displayName || b.username
  }

  /** The listening notice, worded from what will actually happen (consent snapshot). */
  fullNotice(c: Consent = this.consent): string {
    const name = this.botLabel()
    const logged = c.qa ? ` and logged for review for ${this.ctx.config.qaDays} days` : ''
    const audio = c.qaAudio ? ` Audio is recorded for ${this.ctx.config.qaAudioDays} days.` : ''
    const kept = c.all
      ? `all of it is sent to ${name} and becomes part of its conversation history, whether or not you say its name.`
      : `what's said to ${name} also becomes part of its conversation history.`
    return `${name} is in this voice channel. Everything said here is transcribed (by Google)${logged}; ` +
      `${kept}${audio} \`/voice optout\` to be excluded.`
  }

  speakOnlyNotice(): string {
    return `${this.botLabel()} is in this voice channel and can speak; it is not listening.`
  }

  private lateNotice(userId: string): string {
    const name = this.botLabel()
    const c = this.consent
    return `<@${userId}> heads up: ${name} is listening here — speech is transcribed (by Google)` +
      `${c.qa ? ` and logged for ${this.ctx.config.qaDays} days` : ''}${c.qaAudio ? `, and audio is recorded for ${this.ctx.config.qaAudioDays} days` : ''}; ` +
      `${c.all ? `all of it is sent to ${name} and joins` : `what's said to ${name} joins`} its conversation history. \`/voice optout\` to be excluded.`
  }

  private noticeKey(userId: string): string {
    return `${this.channelId}:${userId}`
  }

  noticeShownTo(userId: string): boolean {
    const e = this.ctx.noticeShown.get(this.noticeKey(userId))
    if (!e || this.ctx.now() - e.at >= NOTICE_TTL_MS) return false
    // Told under narrower terms (no logging, no audio) is not told about what is recorded now.
    return (!this.consent.qa || e.qa) && (!this.consent.qaAudio || e.qaAudio) && (!this.consent.all || e.all === true)
  }

  /** Record that this person has now been told, and what about (the current consent). */
  private markNoticed(userId: string): void {
    this.ctx.noticeShown.set(this.noticeKey(userId), { at: this.ctx.now(), qa: this.consent.qa, qaAudio: this.consent.qaAudio, all: this.consent.all })
  }

  /** Who and what a session record may name: nothing about people when the channel keeps no QA log. */
  private people(present: string[], notice?: string): Record<string, unknown> {
    return this.consent.qa ? { present, ...(notice !== undefined ? { notice } : {}) } : {}
  }

  /**
   * Listening needs a key AND, unless everything is delivered, at least one usable spoken name: otherwise
   * everything is sent and nothing can be addressed.
   */
  private wanted(p: VoicePolicy = this.policy): Consent {
    const all = p.settings.deliver === 'all'
    const listen = p.settings.deliver !== 'off' && this.ctx.keyConfigured() && (all || this.names(p).length > 0)
    return { listen, qa: p.settings.qa, qaAudio: p.settings.qaAudio, all: all && listen }
  }

  private modeName(): 'addressed' | 'everything' | 'off' {
    return !this.consent.listen ? 'off' : this.consent.all ? 'everything' : 'addressed'
  }

  // ── join ──────────────────────────────────────────────────────────────────────────────────────────

  /** Connect, post the notice, then (only then) listen. Throws with a readable reason; leaves on failure. */
  async start(adapterCreator: unknown, opts: { listen: boolean; reason: string; reconnect?: boolean }): Promise<string> {
    const abortIfLeft = () => { if (this.left) throw new Error('left while joining') }
    let ok = false
    const delays = [0, ...JOIN_RETRY_DELAYS]
    let lastErr = ''
    for (let i = 0; i < delays.length && !ok; i++) {
      if (delays[i]) await this.ctx.sleep(delays[i]!)
      abortIfLeft()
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
    abortIfLeft()
    this.connecting = false
    this.conn!.attachMixer(this.mixer)

    // Who is here. Bot-ness is resolved (users.fetch, cached) before the notice so the notice record and
    // the "alone" check see humans only.
    const present = this.ctx.discord.presentUserIds(this.guildId, this.channelId).filter(u => u !== this.ctx.discord.botUserId())
    // A lookup that fails counts as a bot: never noticed, never transcribed, until it resolves.
    const humans: string[] = []
    for (const u of present) { if (!(await this.ctx.discord.isBot(u).catch(() => true))) humans.push(u) }
    abortIfLeft()

    // No usable spoken name: everything would be sent to Google and logged, and nothing could ever be
    // addressed. Join speak-only and say why.
    const noNames = opts.listen && this.policy.settings.deliver !== 'all' && this.names().length === 0
    const listen = opts.listen && !noNames
    const w = this.wanted()
    this.consent = { ...w, listen, all: w.all && listen }
    this.listenMode = this.modeName()
    // The listening notice pings everyone already here, as a late joiner's does.
    this.noticeText = listen ? `${humans.map(u => `<@${u}>`).join(' ')}${humans.length ? ' ' : ''}${this.fullNotice()}` : this.speakOnlyNotice()
    // Back after a dropped connection: the same notice is already in the chat, so it is not posted again unless someone
    // here has not been told (or was told narrower terms). Anyone who arrives later, or is not marked as told, still gets
    // theirs before a word is captured (onUserJoined, onSpeakingStart).
    const post = !(opts.reconnect && humans.every(u => this.noticeShownTo(u)))
    try {
      if (post) await this.ctx.discord.postText(this.channelId, this.noticeText, listen ? humans : [])
    } catch (e) {
      const msg = (e as Error).message
      this.error('notice', msg)
      await this.leave('notice_failed', { silent: true })
      throw new Error(`could not post the notice in the channel's text chat (${msg}) — left without listening`)
    }
    // Left while the notice was posting (connection destroyed, revoked): no listening, no tick.
    abortIfLeft()
    // Only a LISTENING notice counts as having been told.
    if (listen && post) for (const u of humans) this.markNoticed(u)
    if (listen) void this.ctx.discord.primePeople(this.guildId).catch(e => this.error('names', String((e as Error)?.message ?? e)))
    this.qa('session', {
      guild: this.guildId, reason: opts.reason, notice_posted: post, ...this.people(humans, this.noticeText),
      listening: this.listenMode, qa_audio: this.consent.qaAudio, plugin_version: this.ctx.pluginVersion,
      ...(noNames ? { not_listening: 'no_usable_names' } : {}),
      models: { stt: this.ctx.config.sttModel, tts: this.ctx.config.ttsModel, voice: this.ctx.config.ttsVoice },
    })
    // Only now: the notice is up.
    this.listening = listen
    this.starting = false
    if (this.policy.settings.announce) void this.speak({ text: this.noticeText, internal: true }).catch(e => this.error('notice', `spoken notice: ${(e as Error).message}`))
    this.tick = this.ctx.setRepeat(() => this.onTick(), TICK_MS)
    this.ctx.persist()
    // Anyone who arrived while the notice was being posted gets their own notice now.
    for (const u of this.pendingJoiners) void this.onUserJoined(u).catch(e => this.error('notice', String((e as Error).message)))
    this.pendingJoiners.clear()
    const names = humans.map(u => this.labelled(u))
    const why = noNames ? '\nNOT listening: none of the bot\'s names works as a spoken name (each needs ≥ 4 letters and must not be a common word) — set voice.names in access.json' : ''
    return `joined <#${this.channelId}>; ${post ? 'notice posted' : 'notice already up'}; listening: ${this.listenMode}; present: ${names.length ? names.join(', ') : '(nobody else)'}${why}`
  }

  private attach(conn: VConn): void {
    conn.onSpeakingStart(u => this.onSpeakingStart(u))
    conn.onSpeakingEnd(u => this.onSpeakingEnd(u))
    conn.onError(e => this.error('connection', e.message))
    conn.onStatus((to, from, detail) => {
      // During start() the retry loop owns the connection's fate: a Disconnected mid-handshake must not
      // turn into a "left" event that cancels the remaining attempts.
      if (this.left || conn !== this.conn || this.connecting) return
      // Leaving 'ready' is the start of every drop: without its reason in the log, a dead connection is a guess.
      if (from === 'ready' || to === 'disconnected') { this.lastDrop = detail ?? to; this.qa('session', { guild: this.guildId, reason: `conn:${from}>${to}`, ...(detail ? { detail } : {}) }) }
      if (to === 'disconnected') {
        // Plan §2.8: give it 5 s to start reconnecting on its own, else destroy and report.
        void this.ctx.lib.waitStatus(conn, ['signalling', 'connecting', 'ready'], 5_000)
          .then(back => { if (!back && !this.left) return this.leave('connection_lost') })
          .catch(e => this.error('connection', String((e as Error)?.message ?? e)))
      } else if (to === 'destroyed' && !this.left) {
        void this.leave('connection_destroyed').catch(e => this.error('connection', String((e as Error)?.message ?? e)))
      } else if (to === 'ready') {
        this.checkMoved()
      }
    })
  }

  /**
   * A moderator MOVED the bot: the library follows (it rewrites joinConfig.channelId and reconnects), but the
   * notice was posted for the old channel and nobody in the new one was told. Leave and say why.
   * (The runtime also catches this from the bot's own voiceStateUpdate; this is the library-side check.)
   */
  private checkMoved(): boolean {
    const ch = this.conn?.channelId()
    if (this.left || !ch || ch === this.channelId) return false
    void this.leave('moved').catch(e => this.error('connection', String((e as Error)?.message ?? e)))
    return true
  }

  // ── listening ─────────────────────────────────────────────────────────────────────────────────────

  /** SYNCHRONOUS until subscribe(). Do not add an await above it. */
  onSpeakingStart(userId: string): void {
    if (!this.listening || !this.conn || this.left) return
    if (userId === this.ctx.discord.botUserId()) return
    this.lastActivity = this.ctx.now()
    if (this.open.has(userId)) return
    if (this.ctx.optedOut(userId)) { this.trackUnsubscribed(userId, 'optout'); return }
    if (this.ctx.discord.isBotCached(userId) === true) return
    if (this.ctx.ignored(userId)) { this.trackUnsubscribed(userId, 'ignored'); return }
    if (!voiceSpeakerAllowed(this.policy, userId)) { this.trackUnsubscribed(userId, 'excluded'); return }
    if (!this.noticeShownTo(userId)) {
      this.trackUnsubscribed(userId, 'no_notice')
      void this.renotice(userId).catch(e => this.error('notice', String((e as Error)?.message ?? e)))
      return
    }
    if (this.ctx.capReached()) { this.trackUnsubscribed(userId, 'cap'); this.notifyCap(); return }
    if (this.ctx.userCapReached(userId)) { this.trackUnsubscribed(userId, 'user_cap'); return }

    const stream = this.conn.subscribe(userId, this.ctx.config.silenceMs)
    const now = this.ctx.now()
    const decoder = this.ctx.lib.createDecoder()
    const u: OpenUtt = { userId, stream, writer: new OggOpusWriter(), startedAt: now, lastPacketAt: now,
      decoder, gate: new VoiceGate(), pitch: decoder ? new PitchMeter() : null, pitchedMs: null, waiting: decoder !== null, quiet: [], voicedMs: 0, cut: 0, heardPackets: 0, preReady: 0, decryptError: null, discard: false, closed: false, botCheck: null }
    this.open.set(userId, u)
    const conn = this.conn
    stream.on('data', pkt => {
      if (u.closed) return
      // Before the DAVE session is ready the library passes packets through still end-to-end encrypted.
      if (!conn.receiveReady()) { u.preReady++; return }
      const t = this.ctx.now()
      u.heardPackets++
      if (!this.isVoice(u, pkt)) {
        u.quiet.push(pkt)
        // An open mic keeps sending: their sentence ends on silence, not on the packets stopping.
        if (u.waiting) { if (u.quiet.length > PREROLL_PACKETS) u.quiet.shift() }
        else if (t - u.lastPacketAt >= this.ctx.config.silenceMs) this.cutUtterance(u)
        return
      }
      this.lastActivity = t
      if (u.waiting) { u.waiting = false; u.startedAt = t - u.quiet.length * 20 }
      for (const q of u.quiet) u.writer.push(q)
      u.quiet = []
      u.writer.push(pkt)
      u.voicedMs += 20
      u.lastPacketAt = t
      this.maybeBargeIn(userId, t)
      // 60 s without a pause: hand over what there is and keep listening on the same stream. (Destroying it would
      // lose them until their client next stops sending, which an open mic never does.)
      if (u.writer.packetCount >= MAX_UTTERANCE_PACKETS) this.cutUtterance(u)
    })
    stream.on('error', e => { u.decryptError = e.message })
    stream.once('end', () => this.closeUtterance(u))
    stream.once('close', () => this.closeUtterance(u))
    // Bot-ness not known yet: resolve in parallel (capture must start now, synchronously). Until it resolves
    // the utterance is held at close; a bot — or a lookup that FAILS — discards it.
    if (this.ctx.discord.isBotCached(userId) === undefined) {
      u.botCheck = this.ctx.discord.isBot(userId).catch(() => true).then(b => {
        if (b) { u.discard = true; try { stream.destroy() } catch {} }
        return b
      })
    }
  }

  private isVoice(u: OpenUtt, pkt: Buffer): boolean {
    if (!u.decoder) return true
    try {
      const pcm = u.decoder.decode(pkt), voiced = u.gate.push(pcmDb(pcm))
      u.pitch?.push(pcm, voiced)
      return voiced
    } catch { u.pitch = null; return true }   // undecodable: let the transcriber judge
  }

  /** End the current utterance but keep the stream: what follows on it becomes the next one. */
  private cutUtterance(u: OpenUtt): void {
    for (const q of u.quiet.slice(0, TAIL_PACKETS)) u.writer.push(q)
    const seg: OpenUtt = { ...u, pitchedMs: u.pitch?.take() ?? null, closed: true, botCheck: null }
    const end = this.ctx.now()
    const check = u.botCheck
    u.writer = new OggOpusWriter(); u.quiet = u.quiet.slice(-PREROLL_PACKETS)
    u.startedAt = end; u.voicedMs = 0; u.preReady = 0; u.heardPackets = 0
    u.waiting = u.decoder !== null; u.cut++
    if (check) {
      void check.then(isBot => { if (!isBot && !u.discard) this.processClosed(seg, end) })
        .catch(e => this.error('listen', String((e as Error)?.message ?? e)))
    } else if (!u.discard) this.processClosed(seg, end)
  }

  onSpeakingEnd(userId: string): void {
    const un = this.unsub.get(userId)
    if (un) {
      if (un.timer !== null) this.ctx.clearTimer(un.timer)
      un.timer = this.ctx.setTimer(() => this.closeUnsubscribed(userId), this.ctx.config.silenceMs)
    }
  }

  /** Someone we don't capture is talking: time it from speaking events only, and record why. */
  private trackUnsubscribed(userId: string, reason: UnsubReason): void {
    const un = this.unsub.get(userId)
    if (un) { if (un.timer !== null) { this.ctx.clearTimer(un.timer); un.timer = null } return }
    this.unsub.set(userId, { userId, startedAt: this.ctx.now(), reason, timer: null })
  }

  private closeUnsubscribed(userId: string, end = this.ctx.now() - this.ctx.config.silenceMs): void {
    const un = this.unsub.get(userId)
    if (!un) return
    this.unsub.delete(userId)
    const duration = Math.max(0, end - un.startedAt)
    if (un.reason === 'optout') {
      // Opted out: user id, start, length. No transcript, no STT call, no utterance record.
      this.qa('optout', { user_id: userId, start: iso(un.startedAt), duration_ms: duration })
    } else {
      // Not captured, but never SILENT: a reviewer can see someone spoke and why it went unhandled.
      const id = this.ctx.uttId()
      this.qa('utterance', { id, user_id: userId, user: this.ctx.discord.username(userId), start: iso(un.startedAt), end: iso(end), duration_ms: duration, captured: false })
      this.qa('outcome', { id, user_id: userId, outcome: `dropped:${un.reason}` })
    }
  }

  /** Opt-out (or voice_ignore) arrived: destroy any open stream (its close records why) and drop held fragments. */
  dropUser(userId: string, outcome = 'dropped:optout_midway'): void {
    const u = this.open.get(userId)
    if (u) {
      try { u.stream.destroy() } catch {}
      this.closeUtterance(u)
      // An open stream is a mic that is sending, and Discord does not announce that one again: note that it still is.
      if (outcome === 'dropped:ignored') this.trackUnsubscribed(userId, 'ignored')
    }
    this.planner.dropUser(userId, outcome)
  }

  /** No longer ignored: if they are talking right now, listen from here on. Nothing would announce it. */
  heardAgain(userId: string): void {
    const un = this.unsub.get(userId)
    if (un?.reason !== 'ignored' || un.timer !== null) return
    this.closeUnsubscribed(userId, this.ctx.now())
    this.onSpeakingStart(userId)
  }

  /** Why this person's speech may not be used, though the session is listening; null = it may. */
  private barred(userId: string): string | null {
    return this.ctx.ignored(userId) ? 'dropped:ignored' : voiceSpeakerAllowed(this.policy, userId) ? null : 'dropped:excluded'
  }

  private closeUtterance(u: OpenUtt): void {
    if (u.closed) return
    u.closed = true
    this.open.delete(u.userId)
    u.pitchedMs = u.pitch?.take() ?? null
    try { u.decoder?.close() } catch {}
    if (u.discard) return   // a bot: never recorded, never transcribed
    if (u.waiting && u.cut > 0) return   // the silence after their last utterance: already accounted for
    if (!u.waiting) for (const q of u.quiet.slice(0, TAIL_PACKETS)) u.writer.push(q)
    const end = this.ctx.now()
    if (u.botCheck) {
      const check = u.botCheck
      u.botCheck = null
      void check.then(isBot => { if (!isBot && !u.discard) this.processClosed(u, end) })
        .catch(e => this.error('listen', String((e as Error)?.message ?? e)))
      return
    }
    this.processClosed(u, end)
  }

  /** Why speech can no longer go anywhere, or null: the session left, or listening was turned off. */
  private stopped(): string | null {
    return this.left ? 'dropped:left' : !this.listening ? 'dropped:listening_off' : null
  }

  private processClosed(u: OpenUtt, end: number): void {
    const durationMs = u.writer.durationMs
    // Packets came but nobody spoke: a muted headset, a quiet room. Never sent to the transcriber, which makes
    // words up for it.
    const silent = u.decoder !== null && u.heardPackets * 20 >= MIN_UTTERANCE_MS && u.voicedMs < MIN_VOICED_MS
    const start = u.startedAt
    const id = this.ctx.uttId()
    let outcome: string | null = null
    if (this.ctx.optedOut(u.userId)) outcome = 'dropped:optout_midway'
    else if (this.stopped()) outcome = this.stopped()
    else if (this.barred(u.userId)) outcome = this.barred(u.userId)   // an open mic outlives a policy change
    else if (u.decryptError) outcome = 'dropped:decrypt'
    else if (silent) outcome = 'dropped:silence'
    else if (durationMs < MIN_UTTERANCE_MS) outcome = 'dropped:short'
    else if (this.knownNoise(u)) outcome = 'dropped:no_pitch'
    else if (this.ctx.capReached()) outcome = 'dropped:cap'
    else if (this.ctx.userCapReached(u.userId)) outcome = 'dropped:user_cap'
    else if (this.noiseThrottled(u.userId)) outcome = 'dropped:noise'
    const audio = outcome === null ? u.writer.end() : null
    const audioName = audio && this.consent.qaAudio && this.consent.qa ? this.ctx.qa.saveAudio(id, audio) : null
    const base = { id, user_id: u.userId, user: this.ctx.discord.username(u.userId), start: iso(start), end: iso(end), duration_ms: durationMs }
    // An opted-out speaker leaves only what the plan allows: who, when, how long.
    this.qa('utterance', outcome === 'dropped:optout_midway' ? base : { ...base, last_packet: iso(u.lastPacketAt), ...(u.decoder ? { voiced_ms: u.voicedMs, heard_ms: u.heardPackets * 20 } : {}), ...(u.pitchedMs === null ? {} : { pitched_ms: u.pitchedMs }), audio: audioName, pre_ready_dropped: u.preReady })
    if (outcome !== null) {
      this.qa('outcome', { id, user_id: u.userId, outcome })
      if (outcome === 'dropped:decrypt') this.noteDecryptError(u.decryptError!, id)
      if (outcome === 'dropped:cap') this.notifyCap()
      this.planner.poke(u.userId)
      return
    }
    this.ctx.addUsage(u.userId, durationMs)
    const span = { start, end: u.lastPacketAt }
    const list = this.inflight.get(u.userId) ?? []
    list.push(span)
    this.inflight.set(u.userId, list)
    let done = false
    const finish = () => {
      if (done) return
      done = true
      const l = this.inflight.get(u.userId) ?? []
      const i = l.indexOf(span)
      if (i >= 0) l.splice(i, 1)
    }
    this.ctx.enqueueStt({
      id, userId: u.userId, session: this, audio: audio!,
      drop: (o: string) => {
        finish()
        if (o === 'dropped:optout_midway') this.ctx.qa.deleteAudio(id)
        this.qa('outcome', { id, user_id: u.userId, outcome: o })
        this.planner.poke(u.userId)
      },
      run: async () => {
        try {
          const st = this.stopped()
          if (st) { this.qa('outcome', { id, user_id: u.userId, outcome: st }); return }
          await this.transcribeOne(id, u.userId, start, u.lastPacketAt, audio!, u.pitchedMs !== null && !hasPitch(u.pitchedMs, u.voicedMs))
        } finally { finish(); this.planner.poke(u.userId) }
      },
    })
  }

  /**
   * The open-mic throttle: someone whose recent results (last 2 min, at least 5) were more than 80% empty or
   * bracketed noise is not re-sent to STT within 30 s of their last one. Words — "okay", "thanks", a known
   * STT hallucination — never count against them: those are how people answer a question.
   */
  private noiseThrottled(userId: string): boolean {
    const now = this.ctx.now()
    const n = (this.noise.get(userId) ?? []).filter(x => now - x.at < NOISE_WINDOW_MS)
    this.noise.set(userId, n)
    if (n.length < 5) return false
    if (n.filter(x => x.bad).length / n.length <= 0.8) return false
    return now - n[n.length - 1]!.at < 30_000
  }

  /**
   * An open mic beside a keyboard. A clip without pitch is typing, or somebody whispering: which of the two, this
   * person's own clips without pitch have already said. Once those keep coming back without a word they are no longer
   * sent, but for one now and then to see whether that still holds. A clip with a voice in it always goes, and so does
   * whatever is said right after an answer to them.
   */
  private knownNoise(u: OpenUtt): boolean {
    if (u.pitchedMs === null || hasPitch(u.pitchedMs, u.voicedMs)) return false
    const seen = this.pitchless.get(u.userId) ?? []
    if (seen.length < PITCHLESS_NEEDED || seen.filter(x => x.bad).length / seen.length < PITCHLESS_NOISE_SHARE) return false
    if (this.followupUntil(u.userId) !== null) return false
    return this.ctx.now() - seen[seen.length - 1]!.at < PITCHLESS_ASK_AGAIN_MS
  }

  private notePitchless(userId: string, bad: boolean): void {
    this.pitchless.set(userId, [...(this.pitchless.get(userId) ?? []), { at: this.ctx.now(), bad }].slice(-PITCHLESS_KEPT))
  }

  private noteNoise(userId: string, bad: boolean): void {
    const n = this.noise.get(userId) ?? []
    n.push({ at: this.ctx.now(), bad })
    if (n.length > 10) n.shift()
    this.noise.set(userId, n)
  }

  /** Until when this person is inside a follow-up window, or null. */
  private followupUntil(userId: string): number | null {
    const until = this.followups.get(userId)
    if (until === undefined) return null
    if (until < this.ctx.now() - FOLLOWUP_MS) { this.followups.delete(userId); return null }
    return until
  }

  /**
   * Echo: the bot's own voice coming back through someone's open mic. Speech that overlaps (or follows within
   * 1.5 s) something the bot was saying, and whose words are mostly the bot's words, is not that person's.
   */
  private isEcho(text: string, start: number, end: number): boolean {
    const words = normalizeSpeech(text).split(' ').filter(Boolean)
    if (words.length < 2) return false
    const now = this.ctx.now()
    for (const sp of this.spoken) {
      const to = (sp.to ?? now) + ECHO_TAIL_MS
      if (end < sp.from || start > to) continue
      const said = new Set(normalizeSpeech(sp.text).split(' ').filter(Boolean))
      const hit = words.filter(w => said.has(w)).length / words.length
      if (hit > ECHO_OVERLAP) return true
    }
    return false
  }

  private recentAddressed(): string | null {
    const l = this.lastAddressed
    return l && this.ctx.now() - l.at <= LAST_ADDRESSED_TTL_MS ? l.userId : null
  }

  private async transcribeOne(id: string, userId: string, start: number, end: number, audio: Buffer, pitchless: boolean): Promise<void> {
    let text: string, ms: number, model: string
    try {
      const c = this.ctx.config
      const r = await transcribeWithFallback({ fetch: this.ctx.fetch, keyFile: c.keyFile, model: c.sttModel, fallbackModel: c.sttFallbackModel, audio, botNames: this.names(),
        // (asked before the clip is sent, and again before it is sent to the second model)
        again: () => this.ctx.optedOut(userId) || this.stopped() || this.barred(userId) ? null : { people: this.peopleNames(userId), vocabulary: this.vocabulary() } })
      text = r.text; ms = r.ms; model = r.model
      this.sttFails = 0
      if (!r.failed) this.firstSttFails = 0
      else if (!this.ctx.optedOut(userId)) {
        this.error('stt', `heard by ${r.model} instead: ${r.failed}`, id)
        if (++this.firstSttFails === FIRST_STT_FAILS) this.ctx.voiceEvent(this.channelId, 'stt_second_choice', `${c.sttModel} has failed ${FIRST_STT_FAILS} times in a row in <#${this.channelId}>; ${r.model} is transcribing instead (${r.failed.slice(0, 200)})`)
      }
    } catch (e) {
      if (this.ctx.optedOut(userId)) { this.ctx.qa.deleteAudio(id); this.qa('outcome', { id, user_id: userId, outcome: 'dropped:optout_midway' }); return }
      const st = this.stopped() ?? this.barred(userId)
      if (st) { this.qa('outcome', { id, user_id: userId, outcome: st }); return }
      this.qa('outcome', { id, user_id: userId, outcome: 'dropped:stt_error' })
      this.error('stt', (e as Error).message, id)
      if (++this.sttFails === 3) this.ctx.voiceEvent(this.channelId, 'stt_failing', `speech-to-text failed 3 times in a row in <#${this.channelId}> (${(e as Error).message})`)
      return
    }
    // Opted out, left, or listening turned off while this was in flight: no transcript, nothing delivered,
    // and an opted-out person's audio is deleted too.
    if (this.ctx.optedOut(userId)) { this.ctx.qa.deleteAudio(id); this.qa('outcome', { id, user_id: userId, outcome: 'dropped:optout_midway' }); return }
    const st = this.stopped() ?? this.barred(userId)
    if (st) { this.qa('outcome', { id, user_id: userId, outcome: st }); return }
    this.recentStt.push(ms); if (this.recentStt.length > 50) this.recentStt.shift()
    const until = this.followupUntil(userId)
    const inFollowup = until !== null && start <= until
    let cls = classifyTranscript(text, model)
    // "Okay." answering "want me to restart it?" is an answer, not an STT hallucination.
    if (cls === 'hallucination' && inFollowup) cls = 'ok'
    const m = matchName(text, this.names())
    const followup = m.verdict !== 'addressed' && inFollowup
    this.qa('transcript', {
      id, user_id: userId, text, stt_ms: ms, stt_model: model,
      addressed: m.verdict === 'addressed' ? `name:${m.name}:${m.score}` : followup ? 'followup' : 'none',
      near_miss: m.verdict === 'near_miss' ? { window: m.window, name: m.name, score: m.score } : null,
      match_at: m.at, match_words: m.window ? m.window.split(' ').length : 0, words: m.words,
    })
    this.noteNoise(userId, cls === 'empty' || cls === 'noise')
    if (pitchless && cls !== 'hallucination') this.notePitchless(userId, cls !== 'ok')
    if (cls !== 'ok') {
      this.qa('outcome', { id, user_id: userId, outcome: `dropped:${cls === 'empty' ? 'noise' : cls}` })
      return
    }
    if (this.isEcho(text, start, end)) {
      this.qa('outcome', { id, user_id: userId, outcome: 'dropped:echo' })
      return
    }
    const f: Fragment = { id, userId, user: this.ctx.discord.username(userId), start, end, text, nameMatched: m.verdict === 'addressed',
      nameOnly: m.verdict === 'addressed' && !!m.window && m.words <= m.window.split(' ').length }
    this.planner.add(f)
  }

  private async deliver(g: DeliveryGroup): Promise<boolean> {
    if (this.left) return false
    const msgId = this.ctx.ids.next(this.channelId)
    const first = g.fragments[0]!, last = g.fragments[g.fragments.length - 1]!
    const content = g.fragments.map(f => f.text).join(' ')
    const meta: Record<string, string> = {
      chat_id: this.channelId, message_id: msgId, user: g.user, user_id: g.userId,
      ts: iso(first.start), voice: '1', duration_ms: String(Math.round(last.end - first.start)),
      // Only where everything is delivered: was this said to the bot, and how many people could it have been to?
      ...(this.consent.all ? { addressed: g.addressedBy === 'none' ? 'no' : g.addressedBy, people_present: String(this.humansPresent().length) } : {}),
    }
    // They talked over an answer: say how much of it they had heard, once.
    const cut = this.cutOff.get(g.userId)
    if (cut) {
      this.cutOff.delete(g.userId)
      if (this.ctx.now() - cut.at < CUT_OFF_TTL_MS) meta.cut_you_off = cut.heard
    }
    // Written BEFORE the send: if delivery hangs or the process dies, the record of the attempt survives.
    this.qa('delivery', {
      delivery_id: msgId, user_id: g.userId, utterance_ids: g.fragments.map(f => f.id), addressed_by: g.addressedBy,
      content, meta, ...this.ctx.deliveryHealth(),
    })
    this.deliveries.push({ id: msgId, userId: g.userId, utteranceEnd: last.end, at: this.ctx.now(), answered: false })
    if (this.deliveries.length > 200) this.deliveries.shift()
    this.lastAddressed = { userId: g.userId, at: this.ctx.now() }
    return this.ctx.discord.notify(content, meta)
  }

  // ── responses and playback ────────────────────────────────────────────────────────────────────────

  /**
   * Record a response for QA and link it to the delivery it answers: explicitly (a v- id), else — only when
   * the reply did NOT quote a real text message — the oldest unanswered delivery from the last 60 s.
   */
  noteResponse(r: { tool: string; text?: string; file?: string; inReplyTo?: string | null; realReplyTo?: string | null; toUserId?: string | null; channel?: string }): { responseId: string; toUserId: string | null } {
    const now = this.ctx.now()
    let ref: Delivered | undefined
    let linked: 'explicit' | 'inferred' | null = null
    if (r.inReplyTo) {
      ref = this.deliveries.find(d => d.id === r.inReplyTo)
      linked = 'explicit'
    } else if (!r.realReplyTo) {
      ref = this.deliveries.find(d => !d.answered && now - d.at <= LINK_WINDOW_MS)
      if (ref) linked = 'inferred'
    }
    if (ref) ref.answered = true
    const responseId = this.ctx.respId()
    const toUser = r.toUserId ?? ref?.userId ?? null
    this.qa('response', {
      response_id: responseId, tool: r.tool, text: r.text ?? null, file: r.file ?? null,
      in_reply_to: ref?.id ?? r.inReplyTo ?? null, linked, channel: r.channel ?? this.channelId,
      to_user_id: toUser, answered_user_id: ref?.userId ?? null, user_id: toUser,
      reply_to_message: r.realReplyTo ?? null,
      ms_from_utterance_end: ref ? Math.round(now - ref.utteranceEnd) : null,
    })
    this.lastActivity = now
    return { responseId, toUserId: toUser }
  }

  async speak(a: { text: string; style?: string; voice?: string; interrupt?: boolean; toUserId?: string; inReplyTo?: string; internal?: boolean }): Promise<string> {
    if (!this.conn || this.left) throw new Error('not connected')
    const text = String(a.text ?? '').trim()
    if (!text) throw new Error('text is required')
    if (text.length > MAX_SPEAK_CHARS) throw new Error(`text too long (${text.length} > ${MAX_SPEAK_CHARS}); put long things in text chat`)
    // Fail fast on a style that is really a paragraph of direction: the TTS models read such text aloud.
    const style = validateStyle(a.style ?? this.ctx.config.ttsStyle)
    const t0 = this.ctx.now()
    const chunks = speechPieces(text, style).flatMap(p => chunkForTts(p.text, TTS_STREAM_CHUNK_CHARS).map(t => ({ text: t, style: p.style })))
    const resp = this.noteResponse({ tool: a.internal ? 'notice' : 'voice_speak', text, inReplyTo: a.inReplyTo ?? null, toUserId: a.toUserId ?? null, realReplyTo: a.internal ? 'notice' : null })
    const answering = a.internal ? null : a.toUserId ?? resp.toUserId ?? this.recentAddressed()
    if (a.interrupt) this.stop('interrupt', 'speech')
    const gen = this.stopGen
    // The mirror carries what was SAID: the performance tags are stripped from the chat copy only. It posts
    // IN PARALLEL with synthesis and is awaited only for this call's return value, AFTER the answer is
    // queued: a slow or rate-limited chat post never delays the first audio.
    const spoken = stripTtsTags(text)
    const mirrorP: Promise<boolean> = this.policy.settings.mirror && !a.internal
      ? this.ctx.discord.postText(this.channelId, fitMessage(`🔊 ${spoken}`)).then(() => true, e => { this.error('mirror', (e as Error).message); return false })
      : Promise.resolve(false)
    const voice = a.voice?.trim() || this.ctx.config.ttsVoice
    const synth = (p: { text: string; style: string }) => synthesizeStream({ fetch: this.ctx.fetch, keyFile: this.ctx.config.keyFile, model: this.ctx.config.ttsModel, voice, text: p.text, style: p.style })
    let first: TtsStream
    try {
      first = await synth(chunks[0]!)
    } catch (e) {
      const msg = (e as Error).message
      const mirrored = await mirrorP
      this.error('tts', msg)
      if (!mirrored && !a.internal) { try { await this.ctx.discord.postText(this.channelId, fitMessage(spoken)) } catch {} }
      throw new Error(`TTS failed (${msg}); ${mirrored ? 'the text is already in the channel' : 'posted the text in the channel instead'}`)
    }
    // voice_stop / leave happened while this was being prepared: it must not play after the stop.
    if (this.left || this.stopGen !== gen) {
      first.abort()
      this.qa('playback', { response_id: resp.responseId, tool: a.internal ? 'notice' : 'voice_speak', tts_ms: first.firstAudioMs, first_audio_ms: null, played_ms: 0, total_ms: 0, interrupted_by: this.left ? 'leave' : 'voice_stop' })
      return `not played: ${this.left ? 'left the channel' : 'stopped'} while it was being prepared`
    }
    const pb: Playback = {
      responseId: resp.responseId, tool: a.internal ? 'notice' : 'voice_speak', t0, ttsMs: first.firstAudioMs, firstAudioAt: null,
      playedMs: 0, totalMs: 0, items: chunks.length, finished: 0, interruptedBy: null, answering, written: false,
      text: spoken, expectedMs: estimateSpeechSeconds(spoken) * 1000 / this.ctx.config.ttsSpeed,
    }
    this.playbacks.set(resp.responseId, pb)
    let cancelled = false
    const count = (s: TtsStream) => {
      s.done.then(d => { pb.totalMs += (d.bytes / 2 / s.rate) * 1000 / this.ctx.config.ttsSpeed }, e => {
        if (!(e instanceof TtsAborted) && !cancelled) this.error('tts', (e as Error).message)
      })
    }
    count(first)
    // Later chunks are requested one at a time, each once the previous one has finished DOWNLOADING (not
    // playing), and not at all once the answer has been stopped or interrupted.
    const streams: TtsStream[] = [first]
    const cancel = () => { cancelled = true; for (const st of streams) st.abort() }
    // A chunk that FAILS (not one we aborted) ends the answer there: the rest is not played around a hole,
    // the playback is marked tts_error, and the error is logged once.
    const chunkFailed = (i: number, e: unknown) => {
      if (e instanceof TtsAborted || cancelled) return
      // (nothing in the chat says it otherwise, and the tool has already answered "queued")
      if (!this.policy.settings.mirror && !a.internal) void this.ctx.discord.postText(this.channelId, fitMessage(`🔊 ${stripTtsTags(chunks.slice(i).map(c => c.text).join(' '))}`)).catch(() => {})
      this.error('tts', `chunk ${i + 1}/${chunks.length}: ${(e as Error)?.message ?? e}`)
      if (!pb.interruptedBy) pb.interruptedBy = 'tts_error'
      cancel()
    }
    const settledAt: boolean[] = chunks.map(() => false)
    first.done.then(() => { settledAt[0] = true }, e => { settledAt[0] = true; chunkFailed(0, e) })
    let prevDone: Promise<unknown> = first.done.catch(() => {})
    chunks.forEach((c, i) => {
      let ready: Promise<TtsStream>
      if (i === 0) ready = Promise.resolve(first)
      else {
        // (a piece in another style, a whisper, is asked for at once: waiting for a short one before it left a hole between them)
        ready = (c.style !== chunks[i - 1]!.style ? Promise.resolve() : prevDone).then(() => {
          if (cancelled || pb.written) throw new TtsAborted('cancelled')
          return synth(c).then(st => {
            streams.push(st); count(st)
            st.done.then(() => { settledAt[i] = true }, e => { settledAt[i] = true; chunkFailed(i, e) })
            if (cancelled) st.abort()
            return st
          })
        })
        prevDone = ready.then(st => st.done).catch(() => {})
        // Logged here, once; the item's input() then rejects with TtsAborted so the pump does not log it again.
        ready = ready.catch(e => { chunkFailed(i, e); throw new TtsAborted('chunk failed') })
        ready.catch(() => {})   // handled: an item dropped before its turn never awaits it
      }
      this.speech.queue.push({
        responseId: resp.responseId, kind: 'tts', label: `tts ${i + 1}/${chunks.length}`, answering, started: false,
        input: async () => { const st = await ready; return { data: st.pcm, args: ttsArgs(st.rate, this.ctx.config.ttsVolume, this.ctx.config.ttsSpeed) } },
        cancel,
        pending: () => !settledAt[i] && !cancelled,
      })
    })
    // The follow-up window is opened by onPlayerPlaying when this answer's first audio actually PLAYS — not
    // here: queued behind another answer, it would otherwise deliver everything that person says for the whole wait.
    this.pump(this.speech)
    const { queue, current } = this.speech
    const ahead = queue.filter(q => q.responseId !== resp.responseId).length + (current && current.responseId !== resp.responseId ? 1 : 0)
    const mirrored = await mirrorP
    // Everyone it could be for has their headphones off: say so, so the answer can go in text instead.
    const deaf = (answering ? [answering] : this.humansPresent()).filter(u => this.ctx.discord.audioState(this.guildId, u) === 'deafened')
    const unheard = deaf.length > 0 && (answering !== null || deaf.length === this.humansPresent().length)
      ? `; NOT HEARD by ${deaf.map(u => this.ctx.discord.username(u)).join(', ')}: deafened` : ''
    return `queued ${chunks.length} chunk${chunks.length === 1 ? '' : 's'}, ~${estimateSpeechSeconds(spoken)} s, first audio ${first.firstAudioMs} ms` +
      `${ahead ? `; ${ahead} item${ahead === 1 ? '' : 's'} ahead of it (interrupt: true to cut in)` : ''}${mirrored ? '; mirrored' : ''}` +
      unheard
  }

  async play(a: { path?: string; url?: string; volume?: number; speed?: number; effects?: unknown; interrupt?: boolean; next?: boolean; inReplyTo?: string; toUserId?: string }): Promise<string> {
    if (!this.conn || this.left) throw new Error('not connected')
    const hasPath = typeof a.path === 'string' && a.path !== ''
    const hasUrl = typeof a.url === 'string' && a.url !== ''
    if (hasPath === hasUrl) throw new Error('pass exactly one of path or url')
    const effects = mergeEffects(undefined, a.effects)
    const mix: Mix = { volume: clampVolume(a.volume), speed: clampSpeed(a.speed), ...(effects ? { effects } : {}) }
    let item: Omit<PlayItem, 'responseId' | 'answering'>
    let label: string
    if (hasPath) {
      const { real } = checkPlayPath(a.path!, this.ctx.config.mediaRoots, p => this.ctx.discord.assertSendable(p))
      label = basename(real)
      // A seekable fd, not a pipe: an M4A/MP4 with its index at the end plays nothing from a pipe.
      item = { kind: 'file', label, mix, started: false, input: async () => ({ data: { fd: openSync(real, 'r') }, args: playArgs('fd') }) }
    } else {
      // Static checks now (scheme, credentials, literal private address) so they are this call's error. The
      // download happens when the item's TURN comes, in full and with a deadline: a socket held open in the
      // queue dies on its idle timeout and used to wedge the player behind it. The connect-time address
      // check still runs then.
      const u = checkPlayUrl(a.url!)
      label = `${u.host}${u.pathname}`
      const url = u.toString()
      item = { kind: 'url', label, mix, started: false, input: async () => ({ data: this.seekable(await this.ctx.downloadUrl(url)), args: playArgs('fd') }) }
    }
    const resp = this.noteResponse({ tool: 'voice_play', file: label, inReplyTo: a.inReplyTo ?? null, toUserId: a.toUserId ?? null })
    if (a.interrupt) this.stop('interrupt', 'sounds')
    this.playbacks.set(resp.responseId, {
      responseId: resp.responseId, tool: 'voice_play', t0: this.ctx.now(), ttsMs: null, firstAudioAt: null,
      playedMs: 0, totalMs: 0, items: 1, finished: 0, interruptedBy: null, answering: null, written: false, text: null, expectedMs: null,
    })
    // Nobody is "answered" by a sound: talking neither stops it nor opens a follow-up window (that would deliver all
    // their chatter for the length of a song).
    const it: PlayItem = { ...item, responseId: resp.responseId, answering: null }
    if (a.next) this.sounds.queue.unshift(it)
    else this.sounds.queue.push(it)
    const ahead = this.sounds.queue.indexOf(it) + (this.sounds.current ? 1 : 0)
    this.pump(this.sounds)
    if (this.sounds.current?.started && this.sounds.queue[0] === it) void this.prepare(it).catch(() => {})
    return `${ahead ? 'queued' : 'playing'} ${label}, length unknown until played (capped at 10 min)${ahead ? `; ${ahead} ahead of it` : ''}`
  }

  /** Change the sound playing now (or about to) without restarting it. Queued ones keep their own volume and speed. */
  adjust(a: { volume?: unknown; speed?: unknown; effects?: unknown }): string {
    if (a.volume === undefined && a.speed === undefined && a.effects === undefined) throw new Error('pass volume, speed or effects')
    const it = this.sounds.current
    if (!it?.mix) throw new Error('no sound is playing')
    const old = it.mix
    it.mix = { volume: a.volume === undefined ? old.volume : clampVolume(a.volume), speed: a.speed === undefined ? old.speed : clampSpeed(a.speed) }
    const effects = mergeEffects(old.effects, a.effects)
    if (effects) it.mix.effects = effects
    this.sounds.player.adjust(it.mix)
    const said = (k: 'volume' | 'speed') => `${k} ${old[k] === it.mix![k] ? '' : `${old[k]} → `}${it.mix![k]}`
    const was = describeEffects(old.effects) || 'no effects', is = describeEffects(effects) || 'no effects'
    return `${it.label}: ${said('volume')}, ${said('speed')}${was === is ? (effects ? `, ${is}` : '') : `, ${was} → ${is}`}`
  }

  /** A downloaded file as a seekable fd: written 0600 to the private scratch dir, opened, and unlinked at once. */
  private seekable(buf: Buffer): FdInput {
    mkdirSync(this.ctx.scratchDir, { recursive: true, mode: 0o700 })
    const p = join(this.ctx.scratchDir, `play-${process.pid}-${this.ctx.now()}-${Math.random().toString(36).slice(2)}`)
    writeFileSync(p, buf, { mode: 0o600 })
    try { return { fd: openSync(p, 'r') } } finally { try { unlinkSync(p) } catch {} }
  }

  /** Stop a track (both, if not told which) and clear its queue. Returns how many queued items were dropped. */
  stop(reason: string, which?: TrackName): number {
    // player.stop() reports its Idle synchronously, which looks exactly like a song that ended by itself.
    this.stopping = true
    try {
      if (which !== 'sounds') this.stopGen++
      return (which !== 'sounds' ? this.stopTrack(this.speech, reason) : 0) + (which !== 'speech' ? this.stopTrack(this.sounds, reason) : 0)
    } finally { this.stopping = false }
  }

  /** End the sound playing now; the next one queued starts. */
  skip(): string {
    const tr = this.sounds, c = tr.current
    if (!c) throw new Error('no sound is playing')
    const rest = tr.queue
    tr.queue = []
    this.stop('skip', 'sounds')
    tr.queue = rest
    const then = rest.length ? `now ${rest[0]!.label}${rest.length > 1 ? ` (+${rest.length - 1} queued)` : ''}` : 'nothing else queued'
    this.pump(tr)
    return `skipped ${c.label}; ${then}`
  }

  private stopTrack(tr: Track, reason: string): number {
    const cleared = tr.queue.length
    for (const it of tr.queue) this.finishItem(it, reason)
    tr.queue = []
    const c = tr.current
    if (c) {
      const pb = this.playbacks.get(c.responseId)
      if (pb && !pb.interruptedBy) pb.interruptedBy = reason
      // Abort its TTS request too (a single-chunk answer has no queued sibling to do it).
      try { c.cancel?.() } catch {}
      // The player reports Idle synchronously from stop() when something was playing or buffering, and
      // onPlayerIdle finishes the item. An item still being prepared (player already idle) gets no event:
      // finish it here.
      tr.player.stop()
      if (tr.current === c) { tr.current = null; this.finishItem(c, reason) }
    }
    return cleared
  }

  trackInfo(which: TrackName): { current: string | null; queued: number; next: string[]; mix?: Mix } {
    const { current, queue } = this[which]
    return { current: current?.label ?? null, queued: queue.length, next: queue.map(q => q.label), mix: current?.mix }
  }

  /** Fetch it and start its ffmpeg, which then waits with a third of a second ready. */
  private prepare(item: PlayItem): Promise<void> {
    item.prep = (async () => {
      const { data, args } = await item.input()
      if (item.dropped) { release(data); return }
      if (Buffer.isBuffer(data) && data.length === 0) throw new Error('nothing to play')
      item.tc = transcode(this.ctx.config.ffmpegPath, args, data)
      item.tc.done.catch(e => this.error('ffmpeg', (e as Error).message))
    })()
    item.prep.catch(() => {})                                // reported when its turn comes
    return item.prep
  }

  private pump(tr: Track): void {
    if (tr.current || tr.queue.length === 0 || !this.conn || this.left) return
    const item = tr.queue.shift()!
    tr.current = item
    // The watchdog covers PREPARING too: an input that never resolves (a stalled earlier chunk, a download
    // that hangs) is skipped like a stream that never starts.
    this.watch(tr, item)
    void (async () => {
      try {
        await (item.prep ?? this.prepare(item))
        if (tr.current !== item || !item.tc) return          // stopped or skipped while preparing
        item.res = tr.player.play(item.tc.stdout, item.mix)
      } catch (e) {
        if (!(e instanceof TtsAborted)) this.error(item.kind === 'tts' ? 'tts' : 'play', (e as Error).message)
        if (tr.current === item) { tr.current = null; this.finishItem(item, null); this.pump(tr) }
      }
    })().catch(e => this.error('play', String((e as Error)?.message ?? e)))
  }

  /**
   * Playback watchdog. An item that never starts playing, or stops making progress, is abandoned
   * with an error and the queue moves on — so one dead stream cannot wedge its track.
   */
  private watch(tr: Track, item: PlayItem): void {
    const startedAt = this.ctx.now()
    // A URL is downloaded while its item is current: allow the download deadline before "did not start".
    const startTimeout = PLAY_START_TIMEOUT_MS + (item.kind === 'url' ? PLAY_DOWNLOAD_DEADLINE_MS : 0)
    let lastMs = 0
    let lastProgressAt = startedAt
    item.watch = this.ctx.setRepeat(() => {
      if (tr.current !== item) { if (item.watch !== undefined) this.ctx.clearRepeat(item.watch); return }
      const now = this.ctx.now()
      const played = item.res ? item.res.playbackMs() : 0
      if (played > lastMs) { lastMs = played; lastProgressAt = now; return }
      const stalled = !item.started ? now - startedAt > startTimeout : now - lastProgressAt > PLAY_STALL_MS
      if (!stalled) return
      this.error('play', `${item.label}: ${item.started ? `no progress for ${PLAY_STALL_MS / 1000} s` : `did not start within ${startTimeout / 1000} s`} — skipped`)
      const pb = this.playbacks.get(item.responseId)
      if (pb && !pb.interruptedBy) pb.interruptedBy = 'stalled'
      try { item.cancel?.() } catch {}
      try { item.tc?.kill() } catch {}
      tr.player.stop()
      if (tr.current === item) { tr.current = null; this.finishItem(item, 'stalled'); this.pump(tr) }
    }, 1000)
  }

  private onPlayerPlaying(tr: Track): void {
    const item = tr.current
    if (!item) return
    if (item.started) return
    item.started = true
    const after = this.sounds.queue[0]
    if (tr === this.sounds && after && !after.prep) void this.prepare(after).catch(() => {})
    this.lastActivity = this.ctx.now()
    const pb = this.playbacks.get(item.responseId)
    if (pb && pb.firstAudioAt === null) {
      pb.firstAudioAt = this.ctx.now()
      this.recentFirstAudio.push(pb.firstAudioAt - pb.t0); if (this.recentFirstAudio.length > 50) this.recentFirstAudio.shift()
    }
    if (item.kind === 'tts' && pb) {
      // The follow-up window opens when a spoken answer is HEARD (it was queued until now).
      if (pb.answering) this.followups.set(pb.answering, Infinity)
      if (pb.text && !this.spoken.some(x => x.responseId === pb.responseId)) {
        this.spoken.push({ responseId: pb.responseId, text: pb.text, from: this.ctx.now(), to: null })
        if (this.spoken.length > 10) this.spoken.shift()
      }
    }
  }

  private onPlayerIdle(tr: Track): void {
    const item = tr.current
    if (!item) return
    if (tr.player.status() !== 'idle') return
    tr.current = null
    // A TTS stream that went quiet mid-answer WITHOUT finishing: the player ran out (after its 5 s allowance)
    // and went idle. That is a cut answer, not an ended one: abort the request, drop the rest of the answer
    // (it would wait on this stream for up to 2 minutes and then play stale), and record it.
    if (item.kind === 'tts' && item.pending?.()) {
      this.error('tts', `${item.label}: the stream stopped delivering audio mid-answer — the rest of the answer was dropped`)
      const pb = this.playbacks.get(item.responseId)
      if (pb && !pb.interruptedBy) pb.interruptedBy = 'starved'
      try { item.cancel?.() } catch {}
      const rest = tr.queue.filter(q => q.responseId === item.responseId)
      tr.queue = tr.queue.filter(q => q.responseId !== item.responseId)
      this.finishItem(item, 'starved')
      for (const it of rest) this.finishItem(it, 'starved')
      this.pump(tr)
      return
    }
    // A file or download that "played" without a single frame (an unsupported or unreadable file): an error.
    if (item.kind !== 'tts' && (!item.res || item.res.playbackMs() === 0)) {
      this.error('play', `${item.label}: nothing played (unsupported, empty or unreadable audio)`)
      this.finishItem(item, 'nothing_played')
      this.pump(tr)
      return
    }
    this.finishItem(item, null)
    this.pump(tr)
  }

  private finishItem(item: PlayItem, interruptedBy: string | null): void {
    if (item.watch !== undefined) { this.ctx.clearRepeat(item.watch); item.watch = undefined }
    item.dropped = true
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
    this.qa('playback', {
      response_id: pb.responseId, tool: pb.tool, tts_ms: pb.ttsMs,
      first_audio_ms: pb.firstAudioAt === null ? null : Math.round(pb.firstAudioAt - pb.t0),
      played_ms: pb.playedMs, total_ms: pb.tool === 'voice_play' ? pb.playedMs : Math.round(pb.totalMs),
      expected_ms: pb.expectedMs, interrupted_by: pb.interruptedBy,
    })
    if (pb.tool === 'voice_play') this.songOver(item.label, pb)
    const now = this.ctx.now()
    // The person being answered gets the follow-up window from the END of a spoken answer they HEARD.
    if (pb.tool === 'voice_speak' && pb.answering && pb.firstAudioAt !== null && this.followups.get(pb.answering) === Infinity) {
      this.followups.set(pb.answering, now + FOLLOWUP_MS)
    }
    if (pb.tool === 'voice_speak' && pb.answering && pb.interruptedBy === pb.answering) {
      const s = (ms: number) => (ms / 1000).toFixed(1)
      const of = Math.max(pb.expectedMs ?? 0, pb.totalMs, pb.playedMs)
      this.cutOff.set(pb.answering, { at: now, heard: pb.playedMs > 0 ? `heard ${s(pb.playedMs)} s of your last answer (about ${s(of)} s)` : 'heard none of your last answer' })
    }
    const sp = this.spoken.find(x => x.responseId === pb.responseId)
    if (sp) sp.to = now
    this.spoken = this.spoken.filter(x => x.to === null || now - x.to < 120_000)
  }

  /**
   * A song finished, or never played. Told only when it is news: not when someone stopped it, not with another song
   * already queued behind it, not to an empty room.
   */
  private songOver(label: string, pb: Playback): void {
    if (this.stopping || this.left || this.ctx.discord.dunk(this.channelId)) return
    const humans = this.humansPresent()
    if (humans.length === 0) return
    const failed = pb.firstAudioAt === null || pb.interruptedBy === 'nothing_played' || pb.interruptedBy === 'stalled'
    const more = this.sounds.queue.length
    if (!failed && more > 0) return
    const sec = Math.round(pb.playedMs / 1000)
    const time = `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
    this.ctx.voiceEvent(this.channelId, failed ? 'song_failed' : 'song_ended',
      failed ? `${label} ${pb.firstAudioAt === null || sec === 0 ? 'did not play' : `broke off after ${time}`}${more ? `; ${more} more queued` : '; nothing else queued'}`
        : `${label} finished (${time}); nothing else queued; here now: ${humans.map(u => this.labelled(u)).join(', ')}`)
  }

  /**
   * Only the person being answered can stop what the bot says, and only by talking over it for config.bargeMs (4 s) in
   * all: pauses under a second do not count and do not reset it, a longer one does. Speech from before the answer became
   * audible does not count either. What is playing on the other track goes on.
   */
  private maybeBargeIn(userId: string, t: number): void {
    const tr = this.speech, cur = tr.current
    if (!cur || cur.answering !== userId) return
    if (this.policy.settings.bargeIn !== 'answered' || tr.player.status() !== 'playing') return
    const o = this.talkedOver
    if (o.responseId !== cur.responseId || t - o.lastAt > TALKED_OVER_GAP_MS) { o.responseId = cur.responseId; o.ms = 0 }
    o.ms += 20; o.lastAt = t
    if (o.ms < this.ctx.config.bargeMs) return
    const pb = this.playbacks.get(cur.responseId)
    if (pb) pb.interruptedBy = userId
    const rest = tr.queue.filter(q => q.responseId === cur.responseId)
    tr.queue = tr.queue.filter(q => q.responseId !== cur.responseId)
    try { cur.cancel?.() } catch {}
    for (const it of rest) this.finishItem(it, userId)
    tr.player.stop()
  }

  // ── health, consent changes, auto-leave ───────────────────────────────────────────────────────────

  private error(component: string, message: string, id?: string): void {
    this.ctx.qa.write('error', { component, channel: this.channelId, ...(id ? { id } : {}), code: message.slice(0, 300) })
    this.recentErrors.push(`${new Date(this.ctx.now()).toISOString()} ${component}: ${message.slice(0, 160)}`)
    if (this.recentErrors.length > 10) this.recentErrors.shift()
    this.ctx.log(`voice ${component} (${this.channelId}): ${message}`)
  }

  private noteDecryptError(msg: string, id: string): void {
    const now = this.ctx.now()
    this.decryptErrors = this.decryptErrors.filter(t => now - t < 60_000)
    this.decryptErrors.push(now)
    this.error('decrypt', msg, id)
    if (this.decryptErrors.length === 3) this.ctx.voiceEvent(this.channelId, 'decrypt_errors', `3 utterances lost to decrypt errors in a minute in <#${this.channelId}>`)
  }

  private notifyCap(): void {
    if (this.capNotified) return
    this.capNotified = true
    this.ctx.voiceEvent(this.channelId, 'daily_cap', `daily transcription cap reached (${this.ctx.config.dailyMinutes} min); listening is paused until 00:00 UTC`)
  }

  /** "alice", or "alice (muted)" / "alice (deafened)". */
  labelled(userId: string): string {
    const a = this.ctx.discord.audioState(this.guildId, userId)
    return this.ctx.discord.username(userId) + (a ? ` (${a})` : '') + (this.ctx.ignored(userId) ? ' (ignored by you)' : '')
  }

  /** Names that may come up, for the transcriber: who is here first, then others known in the server. Not who opted out. */
  peopleNames(speaker: string): string[] {
    const known = new Map(this.ctx.discord.knownPeople(this.guildId).map(p => [p.id, p.names]))
    const here = [...new Set([speaker, ...this.humansPresent()])]
    const rest = [...known.keys()].filter(id => !here.includes(id)).reverse()   // (the newest first: the list is cut at 40)
    return [...here, ...rest].filter(id => !this.ctx.optedOut(id))
      .flatMap(id => known.get(id) ?? [this.ctx.discord.username(id)]).filter(n => !/^\d+$/.test(n))
  }

  /** The word list, without the names of those who have opted out (a list may well have a part for people). */
  private vocabulary(): string[] {
    const c = this.ctx.config
    const known = new Map(this.ctx.discord.knownPeople(this.guildId).map(p => [p.id, p.names]))
    const gone = [...new Set([...known.keys(), ...this.humansPresent()])].filter(id => this.ctx.optedOut(id))
    return wordsFor(readVocabulary(c.vocabFile, m => this.error('vocabulary', m), c.vocabFileSet), id => this.ctx.optedOut(id), gone.flatMap(id => [...known.get(id) ?? [], this.ctx.discord.username(id)]))
  }

  humansPresent(): string[] {
    const bot = this.ctx.discord.botUserId()
    return this.ctx.discord.presentUserIds(this.guildId, this.channelId).filter(u => u !== bot && this.ctx.discord.isBotCached(u) !== true)
  }

  /**
   * The policy changed under a running session. Less recording applies at once; MORE (listening, logging,
   * audio) applies only once a new notice saying so has posted.
   */
  private async applyPolicy(p: VoicePolicy): Promise<void> {
    this.policy = p
    const want = this.wanted(p)
    const c = this.consent
    if (c.listen && !want.listen) {
      // deliver:"off" (or the key file went away): stop listening now, and say so.
      this.listening = false
      this.listenMode = 'off'
      this.consent = { ...c, listen: false, all: false }
      for (const u of [...this.open.values()]) { try { u.stream.destroy() } catch {} ; this.closeUtterance(u) }
      this.planner.dropAll('dropped:listening_off')
      this.qa('session', { guild: this.guildId, reason: 'listening_stopped' })
      await this.ctx.discord.postText(this.channelId, this.speakOnlyNotice()).catch(e => this.error('notice', (e as Error).message))
      return
    }
    // Less logging / no audio: immediately.
    if (c.qa && !want.qa) this.consent = { ...this.consent, qa: false }
    if (c.qaAudio && !want.qaAudio) this.consent = { ...this.consent, qaAudio: false }
    // Back to "only what is said to me": at once.
    if (c.all && !want.all) { this.consent = { ...this.consent, all: false }; this.listenMode = this.modeName() }
    const more = (want.all && !this.consent.all) || (want.listen && !c.listen) || (want.qa && !this.consent.qa) || (want.qaAudio && !this.consent.qaAudio)
    if (!more) return
    // Speak-only, and staying so: nobody's speech is recorded, so wider logging applies without a notice —
    // posting the listening notice would claim it is transcribing. If listening is turned on later, the full
    // notice posts then, with these terms.
    if (!want.listen && !this.consent.listen) { this.consent = { ...this.consent, qa: want.qa, qaAudio: want.qaAudio }; return }
    if (this.renoticing) return
    // More: post the new notice first, then widen.
    this.renoticing = true
    const next: Consent = { listen: want.listen || this.consent.listen, qa: want.qa, qaAudio: want.qaAudio, all: want.all }
    try {
      const humans = this.humansPresent()
      const text = `${humans.map(u => `<@${u}>`).join(' ')}${humans.length ? ' ' : ''}${this.fullNotice(next)}`
      await this.ctx.discord.postText(this.channelId, text, humans)
      if (this.left) return
      this.consent = next
      this.noticeText = text
      // Only the people who saw THIS notice are told about the wider terms; anyone told earlier under the
      // narrower ones gets a new notice before they are captured again (noticeShownTo checks the terms).
      for (const u of humans) this.markNoticed(u)
      this.qa('session', { guild: this.guildId, reason: 'notice_reposted', ...this.people(humans, text), listening: this.modeName(), qa_audio: next.qaAudio })
      if (next.listen && !this.listening) this.listening = true
      this.listenMode = this.modeName()
    } catch (e) {
      // Retried every tick; logged at most every 10 minutes.
      const now = this.ctx.now()
      if (now - this.widenErrorAt >= WIDEN_ERROR_GAP_MS) {
        this.widenErrorAt = now
        this.error('notice', `policy change not applied, the new notice did not post: ${(e as Error).message}`)
      }
    } finally {
      this.renoticing = false
    }
  }

  onTick(): void {
    if (this.left) return
    const now = this.ctx.now()
    const policy = resolveVoicePolicy(this.ctx.discord.loadAccess(), { id: this.channelId, isThread: false, guildId: this.guildId }, this.ctx.config.deliver)
    if (!policy) { void this.leave('access_revoked').catch(e => this.error('leave', String((e as Error)?.message ?? e))); return }
    void this.applyPolicy(policy).catch(e => this.error('policy', String((e as Error)?.message ?? e)))
    if (this.humansPresent().length === 0) {
      this.aloneSince ??= now
      const alone = this.ctx.config.aloneMinutes * 60_000
      if (alone > 0 && now - this.aloneSince >= alone) { void this.leave('alone').catch(e => this.error('leave', String((e as Error)?.message ?? e))); return }
    } else this.aloneSince = null
    if (this.checkMoved()) return
    const idle = this.ctx.config.idleMinutes * 60_000
    if (idle > 0 && now - this.lastActivity >= idle && [this.speech, this.sounds].every(t => !t.current && t.queue.length === 0)) { void this.leave('idle').catch(e => this.error('leave', String((e as Error)?.message ?? e))); return }
    // A connection stuck outside Ready (signalling/connecting with no way back) is given up on.
    if (this.conn && this.conn.status() !== 'ready') {
      this.notReadySince ??= now
      if (now - this.notReadySince >= CONN_STUCK_MS) { void this.leave('connection_lost').catch(e => this.error('leave', String((e as Error)?.message ?? e))); return }
    } else this.notReadySince = null
    if (!this.ctx.capReached()) this.capNotified = false
    // Those whose voice_ignore has run out while their mic was sending.
    for (const un of [...this.unsub.values()]) if (un.reason === 'ignored' && !this.ctx.ignored(un.userId)) this.heardAgain(un.userId)
    // A stream the library never ended (should not happen; the cap is 60 s) is closed here.
    for (const u of [...this.open.values()]) if (!u.waiting && now - u.startedAt > 65_000) { try { u.stream.destroy() } catch {} ; this.closeUtterance(u) }
    // Notices are refreshed before they lapse, so a long session never silently stops listening to someone.
    if (this.listening) {
      for (const u of this.humansPresent()) {
        const e = this.ctx.noticeShown.get(this.noticeKey(u))
        if (e !== undefined && now - e.at > NOTICE_TTL_MS - NOTICE_REFRESH_MS) void this.renotice(u).catch(e => this.error('notice', String((e as Error)?.message ?? e)))
      }
    }
    this.ctx.persist()
  }

  /** Post a (re)notice for one person: a late joiner, someone whose notice lapsed. Rate-limited per person. */
  private async renotice(userId: string): Promise<void> {
    if (this.left || !this.listening || this.ctx.optedOut(userId) || this.ctx.ignored(userId)) return
    const last = this.renoticeAt.get(userId)
    if (last !== undefined && this.ctx.now() - last < RENOTICE_MIN_GAP_MS) return
    this.renoticeAt.set(userId, this.ctx.now())
    // A lookup that fails counts as a bot (no notice, no capture) until it resolves.
    if (await this.ctx.discord.isBot(userId).catch(() => true)) { this.renoticeAt.delete(userId); return }
    const line = this.lateNotice(userId)
    try {
      await this.ctx.discord.postText(this.channelId, line, [userId])
      if (this.left) return
      this.markNoticed(userId)
      this.qa('session', { guild: this.guildId, reason: 'late_joiner_notice', ...this.people([userId], line) })
    } catch (e) {
      // Not posted: they may try again as soon as they next speak, not in 10 minutes.
      this.renoticeAt.delete(userId)
      this.error('notice', `notice for ${userId}: ${(e as Error).message}`)
    }
  }

  /**
   * Someone came into or went out of our channel: tell the assistant. A leave is held for LEAVE_HOLD_MS, so a client
   * that drops and reconnects is not news, and someone bouncing in and out is reported at most once a minute after
   * their first few — always ending on where they really are.
   */
  onPresence(userId: string, here: boolean): void {
    if (this.left || !this.ctx.config.joinEvents || userId === this.ctx.discord.botUserId()) return
    const p = this.presence.get(userId) ?? { told: !here, here, timer: null, at: [] }
    this.presence.set(userId, p)
    p.here = here
    if (p.timer !== null) { this.ctx.clearTimer(p.timer); p.timer = null }
    if (p.told === here) return
    const now = this.ctx.now()
    p.at = p.at.filter(t => now - t < PRESENCE_WINDOW_MS)
    const gap = p.at.length >= PRESENCE_BURST ? Math.max(0, p.at[p.at.length - 1]! + PRESENCE_GAP_MS - now) : 0
    const wait = Math.max(here ? 0 : LEAVE_HOLD_MS, gap)
    if (wait === 0) void this.tellPresence(userId, p)
    else p.timer = this.ctx.setTimer(() => { p.timer = null; void this.tellPresence(userId, p) }, wait)
  }

  private async tellPresence(userId: string, p: Presence): Promise<void> {
    const here = p.here
    p.told = here
    p.at.push(this.ctx.now())
    // Bots come and go without comment; a lookup that fails counts as a bot, as everywhere else.
    if (await this.ctx.discord.isBot(userId).catch(() => true)) return
    if (this.left || this.ctx.discord.dunk(this.channelId)) return
    const user = this.ctx.discord.username(userId)
    const humans = this.humansPresent()
    const now = humans.length ? humans.map(u => this.labelled(u)).join(', ') : 'nobody else'
    this.ctx.voiceEvent(this.channelId, here ? 'user_joined' : 'user_left',
      `${user} ${here ? 'joined' : 'left'} <#${this.channelId}>; here now: ${now}`, { userId, user, present: humans.length })
  }

  /** A user joined our channel: post their one-line notice; they are not subscribed until it has posted. */
  async onUserJoined(userId: string): Promise<void> {
    if (this.left || userId === this.ctx.discord.botUserId()) return
    // Arrived while the join notice was being posted: noticed once listening starts.
    if (this.starting) { this.pendingJoiners.add(userId); return }
    if (!this.listening) return
    this.lastActivity = this.ctx.now()
    if (this.noticeShownTo(userId)) return
    this.renoticeAt.delete(userId)
    await this.renotice(userId)
  }

  async leave(reason: string, opts: { silent?: boolean } = {}): Promise<void> {
    if (this.left) return
    this.left = true
    this.listening = false
    if (this.tick !== null) this.ctx.clearRepeat(this.tick)
    // Everything still open or held is dropped, never delivered: the session is gone.
    for (const u of [...this.open.values()]) { try { u.stream.destroy() } catch {} ; this.closeUtterance(u) }
    for (const userId of [...this.unsub.keys()]) this.closeUnsubscribed(userId)
    for (const p of this.presence.values()) if (p.timer !== null) { this.ctx.clearTimer(p.timer); p.timer = null }
    this.planner.dropAll('dropped:left')
    this.stop('leave')
    this.mixer.close()
    try { this.conn?.destroy() } catch {}
    this.conn = null
    this.qa('session', { guild: this.guildId, reason, ...this.people(this.humansPresent()) })
    if (!opts.silent) this.ctx.onEnded(this, reason)
    else this.ctx.onEnded(this, `${reason}:silent`)
  }
}

function iso(ms: number): string {
  return new Date(ms).toISOString()
}

/** A chat message cut to Discord's limit (whole UTF-16 code points). */
export function fitMessage(text: string, max = MAX_MESSAGE_CHARS): string {
  if (text.length <= max) return text
  let cut = text.slice(0, max - 1)
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1)
  return cut + '…'
}

/** Input prepared for an item that will not play after all: close what it holds open. */
function release(data: Buffer | Readable | FdInput): void {
  if (Buffer.isBuffer(data)) return
  if (typeof (data as FdInput).fd === 'number') { try { closeSync((data as FdInput).fd) } catch {} ; return }
  try { (data as Readable).destroy() } catch {}
}
