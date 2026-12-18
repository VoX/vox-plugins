/**
 * The voice runtime: one per process, created by server.ts ONLY when DISCORD_VOICE=1 (by dynamic import,
 * so with the flag off none of this, and none of @discordjs/voice's native DAVE module, is ever loaded).
 *
 * Owns: the sessions (one per guild), the six tools, the /voice command, opt-outs, the shared STT queue,
 * the daily cap, the QA log and its retention, the restart/rejoin marker, the turn observer and the digest.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { QaLog } from './qa'
import { VoiceIdAllocator, voiceIdChannel } from './ids'
import { resolveVoicePolicy } from './access'
import { ensureQaDir, type VoiceConfig } from './config'
import { VoiceSession, type SessionCtx, type SttJob } from './session'
import { VOICE_TOOL_DEFS, VOICE_TOOL_NAMES } from './tools'
import { TurnObserver } from './turns'
import { buildDigest } from './report'
import type { FetchLike } from './gemini'
import type { DiscordSide, VoiceLib } from './types'

export const STT_CONCURRENCY = 3
export const REJOIN_MAX_AGE_MS = 10 * 60_000
export const REJOIN_COOLDOWN_MS = 30 * 60_000

export type RejoinEntry = { channel_id: string; joined_at: number; alive_at: number }
export type VoiceState = { connections: Record<string, RejoinEntry>; rejoin_attempted_at?: number | null }

/**
 * Plan §2.8: on start, rejoin only if the connection was alive < 10 min ago AND no rejoin was attempted
 * in the last 30 min. The attempt marker is written BEFORE the rejoin, so a native crash during the join
 * cannot loop: the next start sees the marker and stays out.
 */
export function rejoinDecision(e: RejoinEntry, attemptedAt: number | null | undefined, now: number): 'rejoin' | 'stale' | 'cooldown' {
  if (now - e.alive_at >= REJOIN_MAX_AGE_MS) return 'stale'
  if (attemptedAt && now - attemptedAt < REJOIN_COOLDOWN_MS) return 'cooldown'
  return 'rejoin'
}

export type RuntimeDeps = {
  config: VoiceConfig
  lib: VoiceLib
  discord: DiscordSide
  fetch: FetchLike
  stateDir: string
  presenceFile: string | null
  pluginVersion: string
  now?: () => number
  log(msg: string): void
  timers?: {
    setTimer(fn: () => void, ms: number): unknown
    clearTimer(t: unknown): void
    setRepeat(fn: () => void, ms: number): unknown
    clearRepeat(t: unknown): void
    sleep(ms: number): Promise<void>
  }
}

type Usage = { day: string; ms: number; digest_started?: string; last_digest?: string }

const unrefTimer = <T>(t: T): T => { (t as { unref?: () => void })?.unref?.(); return t }
const realTimers = {
  setTimer: (fn: () => void, ms: number) => unrefTimer(setTimeout(fn, ms)),
  clearTimer: (t: unknown) => clearTimeout(t as ReturnType<typeof setTimeout>),
  setRepeat: (fn: () => void, ms: number) => unrefTimer(setInterval(fn, ms)),
  clearRepeat: (t: unknown) => clearInterval(t as ReturnType<typeof setInterval>),
  sleep: (ms: number) => new Promise<void>(r => setTimeout(r, ms)),
}

export class VoiceRuntime {
  readonly config: VoiceConfig
  readonly qa: QaLog
  readonly sessions = new Map<string, VoiceSession>()   // guildId -> session
  private deps: RuntimeDeps
  private now: () => number
  private timers: NonNullable<RuntimeDeps['timers']>
  private ids = new VoiceIdAllocator()
  private uttSeq = 0
  private respSeq = 0
  private optouts = new Set<string>()
  private noticeShown = new Map<string, number>()
  private sttQueue: SttJob[] = []
  private sttRunning = 0
  private usage: Usage
  private turns: TurnObserver | null
  private stateFile: string
  private optoutFile: string
  private usageFile: string
  private repeats: unknown[] = []

  constructor(deps: RuntimeDeps) {
    this.deps = deps
    this.config = deps.config
    this.now = deps.now ?? Date.now
    this.timers = deps.timers ?? realTimers
    const dir = ensureQaDir(deps.config.qaDir)
    this.qa = new QaLog({ dir, days: deps.config.qaDays, audioDays: deps.config.qaAudioDays, now: this.now, onError: deps.log })
    this.stateFile = join(deps.stateDir, 'voice.json')
    this.optoutFile = join(dir, 'optouts.json')
    this.usageFile = join(dir, 'usage.json')
    try { for (const u of JSON.parse(readFileSync(this.optoutFile, 'utf8')) as string[]) if (typeof u === 'string') this.optouts.add(u) } catch { /* none yet */ }
    this.usage = this.readUsage()
    this.turns = deps.presenceFile ? new TurnObserver(deps.presenceFile, () => deps.discord.health().quota_alarm, this.now) : null
  }

  // ── tools ─────────────────────────────────────────────────────────────────────────────────────────

  get toolDefs() { return VOICE_TOOL_DEFS }
  handles(name: string): boolean { return VOICE_TOOL_NAMES.has(name) }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      case 'voice_join': return this.join(String(args.channel_id ?? ''), 'join')
      case 'voice_leave': {
        const s = this.pick(args.guild_id as string | undefined, undefined)
        await s.leave('voice_leave')
        return `left <#${s.channelId}>`
      }
      case 'voice_status': return this.status()
      case 'voice_speak': {
        const s = this.pick(args.guild_id as string | undefined, args.in_reply_to as string | undefined)
        return s.speak({
          text: String(args.text ?? ''), style: str(args.style), voice: str(args.voice), interrupt: args.interrupt === true,
          toUserId: str(args.to_user_id), inReplyTo: str(args.in_reply_to),
        })
      }
      case 'voice_play': {
        const s = this.pick(args.guild_id as string | undefined, args.in_reply_to as string | undefined)
        return s.play({ path: str(args.path), url: str(args.url), volume: args.volume as number | undefined, interrupt: args.interrupt === true, inReplyTo: str(args.in_reply_to) })
      }
      case 'voice_stop': {
        const s = this.pick(args.guild_id as string | undefined, undefined)
        return `stopped; cleared ${s.stop('voice_stop')}`
      }
      default: throw new Error(`unknown voice tool ${name}`)
    }
  }

  /** The session a call is about: by guild_id, by the channel of an in_reply_to id, or the only one. */
  private pick(guildId?: string, inReplyTo?: string): VoiceSession {
    if (guildId) {
      const s = this.sessions.get(guildId)
      if (!s) throw new Error(`not in a voice channel in guild ${guildId}`)
      return s
    }
    if (inReplyTo) {
      const ch = voiceIdChannel(inReplyTo)
      const s = [...this.sessions.values()].find(x => x.channelId === ch)
      if (s) return s
    }
    const all = [...this.sessions.values()]
    if (all.length === 1) return all[0]!
    if (all.length === 0) throw new Error('not in any voice channel — voice_join first')
    throw new Error(`in ${all.length} voice channels; pass guild_id (${all.map(s => `${s.guildId} → <#${s.channelId}>`).join(', ')})`)
  }

  keyConfigured(): boolean {
    return this.config.keyFile !== null && existsSync(this.config.keyFile)
  }

  async join(channelId: string, reason: string): Promise<string> {
    if (!/^\d{17,20}$/.test(channelId)) throw new Error('channel_id must be a channel snowflake')
    const info = await this.deps.discord.voiceChannel(channelId)
    if (!info) throw new Error(`channel ${channelId} not found, or not one I can see`)
    if (info.kind === 'stage') throw new Error('stage channels are not supported (v1 joins voice channels only)')
    if (info.kind !== 'voice') throw new Error(`<#${channelId}> is not a voice channel`)
    const policy = resolveVoicePolicy(this.deps.discord.loadAccess(), { id: channelId, isThread: false, guildId: info.guildId })
    if (!policy) throw new Error(`voice is not enabled for <#${channelId}> — the owner turns it on with /access (voice:true) or voice.enabled in access.json`)
    if (info.missingPerms.length) throw new Error(`missing permissions in <#${channelId}>: ${info.missingPerms.join(', ')}`)
    const existing = this.sessions.get(info.guildId)
    if (existing && !existing.left) {
      if (existing.channelId === channelId) return `already in <#${channelId}>`
      throw new Error(`already in <#${existing.channelId}> in this server (one connection per server) — voice_leave first`)
    }
    if (policy.settings.context) this.deps.log('voice: voice.context is set but context lines are not built (decision 4: off); ignoring')
    const wantsListen = policy.settings.deliver === 'addressed'
    const listen = wantsListen && this.keyConfigured()
    const s = new VoiceSession(this.ctx(), { guildId: info.guildId, channelId, name: info.name }, policy)
    this.sessions.set(info.guildId, s)
    const out = await s.start(info.adapterCreator, { listen, reason })
    if (this.sessions.size === 1) this.turns?.start(r => this.qa.write('turn', r), this.timers)
    return wantsListen && !listen ? `${out}\n(not listening: no Gemini key file — set DISCORD_VOICE_KEY_FILE)` : out
  }

  private ctx(): SessionCtx {
    return {
      config: this.config,
      lib: this.deps.lib,
      discord: this.deps.discord,
      qa: this.qa,
      ids: this.ids,
      fetch: this.deps.fetch,
      now: this.now,
      ...this.timers,
      optedOut: u => this.optouts.has(u),
      capReached: () => this.capReached(),
      addUsage: ms => this.addUsage(ms),
      enqueueStt: job => { this.sttQueue.push(job); this.drainStt() },
      uttId: () => `u_${this.ids.boot}_${++this.uttSeq}`,
      respId: () => `r_${this.ids.boot}_${++this.respSeq}`,
      noticeShown: this.noticeShown,
      deliveryHealth: () => ({ ...this.deps.discord.health(), ...(this.turns?.health() ?? { turn_running: null, last_stop_at: null }) }),
      voiceEvent: (ch, kind, text) => this.voiceEvent(ch, kind, text),
      onEnded: (s, reason) => this.onEnded(s, reason),
      persist: () => this.persist(),
      pluginVersion: this.deps.pluginVersion,
      log: this.deps.log,
    }
  }

  private drainStt(): void {
    while (this.sttRunning < STT_CONCURRENCY && this.sttQueue.length > 0) {
      const job = this.sttQueue.shift()!
      this.sttRunning++
      void job.run().catch(e => this.deps.log(`voice stt job: ${e}`)).finally(() => { this.sttRunning--; this.drainStt() })
    }
  }

  // ── daily cap ─────────────────────────────────────────────────────────────────────────────────────

  private today(): string { return new Date(this.now()).toISOString().slice(0, 10) }

  private readUsage(): Usage {
    try {
      const u = JSON.parse(readFileSync(this.usageFile, 'utf8')) as Usage
      if (typeof u.day === 'string' && typeof u.ms === 'number') return u
    } catch { /* none yet */ }
    return { day: this.today(), ms: 0 }
  }

  private writeJson(file: string, obj: unknown): void {
    try {
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 })
      renameSync(tmp, file)
    } catch (e) { this.deps.log(`voice: write ${file} failed: ${(e as Error).message}`) }
  }

  capReached(): boolean {
    if (this.usage.day !== this.today()) { this.usage = { ...this.usage, day: this.today(), ms: 0 }; this.writeJson(this.usageFile, this.usage) }
    return this.usage.ms >= this.config.dailyMinutes * 60_000
  }

  private addUsage(ms: number): void {
    this.capReached()
    this.usage.ms += ms
    this.writeJson(this.usageFile, this.usage)
  }

  minutesToday(): number {
    this.capReached()
    return Math.round((this.usage.ms / 60_000) * 10) / 10
  }

  // ── opt-out ───────────────────────────────────────────────────────────────────────────────────────

  /** Immediately: into the set, open streams destroyed, queued STT dropped; an in-flight result is ignored on return. */
  optout(userId: string): boolean {
    const had = this.optouts.has(userId)
    this.optouts.add(userId)
    this.writeJson(this.optoutFile, [...this.optouts])
    for (const s of this.sessions.values()) s.dropUser(userId)
    const keep: SttJob[] = []
    for (const j of this.sttQueue) { if (j.userId === userId) j.drop(); else keep.push(j) }
    this.sttQueue = keep
    return !had
  }

  optin(userId: string): boolean {
    const had = this.optouts.delete(userId)
    if (had) this.writeJson(this.optoutFile, [...this.optouts])
    return had
  }

  isOptedOut(userId: string): boolean { return this.optouts.has(userId) }

  /** The /voice slash command. Anyone may run it; it only ever acts on the caller. */
  slash(userId: string, action: string, guildId: string | null): string {
    switch (action) {
      case 'optout': {
        const changed = this.optout(userId)
        return (changed ? 'opted out. ' : 'you were already opted out. ') +
          "I won't capture or transcribe you in any voice channel; your talking time is logged (no words) so a reviewer can see why it went unhandled. " +
          'Earlier QA records about you stay until they expire unless you run `/voice forget`.'
      }
      case 'optin':
        return this.optin(userId) ? 'opted back in: speech in a voice channel I am in is transcribed again, after the notice.' : "you weren't opted out."
      case 'forget': {
        const r = this.qa.forget(userId)
        return `deleted ${r.records} QA record${r.records === 1 ? '' : 's'} and ${r.audio} audio file${r.audio === 1 ? '' : 's'} about you. ` +
          "Anything you said TO the bot that was delivered to it is also in its Claude session history and that history's backups, which /voice forget cannot reach."
      }
      case 'status': {
        const s = guildId ? this.sessions.get(guildId) : undefined
        const where = s ? `I'm in <#${s.channelId}> here, listening: ${s.listening ? 'addressed' : 'off'}.` : "I'm not in a voice channel in this server."
        return `${where} You are ${this.optouts.has(userId) ? 'OPTED OUT' : 'not opted out'}. ` +
          `While I listen, speech is transcribed by Google and logged for ${this.config.qaDays} days; what's said to me also goes into my conversation history. ` +
          '`/voice optout`, `/voice optin`, `/voice forget`.'
      }
      default: return 'use optout, optin, forget or status'
    }
  }

  // ── status ────────────────────────────────────────────────────────────────────────────────────────

  status(): string {
    const lines: string[] = []
    if (this.sessions.size === 0) lines.push('not in any voice channel')
    for (const s of this.sessions.values()) {
      const q = s.queueInfo()
      const present = s.humansPresent().map(u => this.deps.discord.username(u))
      lines.push(
        `<#${s.channelId}> (guild ${s.guildId}) — joined ${Math.round((this.now() - s.joinedAt) / 60_000)} min ago; listening: ${s.listening ? 'addressed' : 'off'}`,
        `  present: ${present.length ? present.join(', ') : '(nobody)'}`,
        `  playing: ${q.current ?? '(nothing)'}; queued: ${q.queued}`,
        `  latency: first audio p50 ${p50(s.recentFirstAudio)} ms; STT p50 ${p50(s.recentStt)} ms`,
        ...(s.recentErrors.length ? [`  recent errors:`, ...s.recentErrors.slice(-3).map(e => `    ${e}`)] : []),
      )
    }
    lines.push(`transcribed today: ${this.minutesToday()} of ${this.config.dailyMinutes} min; opted out: ${this.optouts.size}; STT queue: ${this.sttQueue.length} (+${this.sttRunning} running)`)
    if (!this.keyConfigured()) lines.push('Gemini key file: NOT configured (DISCORD_VOICE_KEY_FILE) — no TTS, no listening')
    return lines.join('\n')
  }

  // ── events, ending, persistence ───────────────────────────────────────────────────────────────────

  voiceEvent(channelId: string, kind: string, text: string): void {
    const meta = { chat_id: channelId, message_id: this.ids.next(channelId), user: 'voice', user_id: '', ts: new Date(this.now()).toISOString(), voice: '1', voice_event: kind }
    this.qa.write('session', { channel: channelId, reason: `event:${kind}`, text })
    void this.deps.discord.notify(`[voice event: ${kind}] ${text}`, meta)
  }

  private onEnded(s: VoiceSession, reason: string): void {
    if (this.sessions.get(s.guildId) === s) this.sessions.delete(s.guildId)
    if (this.sessions.size === 0) this.turns?.stop(this.timers)
    this.persist()
    const quiet = reason === 'voice_leave' || reason.endsWith(':silent') || reason === 'join_failed' || reason === 'shutdown'
    if (!quiet) {
      const why: Record<string, string> = {
        alone: 'nobody else was in the channel for 2 minutes', idle: 'nothing was said or played for 30 minutes',
        access_revoked: 'voice access for the channel was removed', connection_lost: 'the voice connection dropped and did not recover',
        connection_destroyed: 'the voice connection was destroyed',
      }
      this.voiceEvent(s.channelId, 'left', `left <#${s.channelId}>: ${why[reason] ?? reason}`)
    } else if (reason === 'join_failed') {
      this.voiceEvent(s.channelId, 'join_failed', `could not join <#${s.channelId}> after 3 attempts`)
    }
  }

  readState(): VoiceState {
    try {
      const st = JSON.parse(readFileSync(this.stateFile, 'utf8')) as VoiceState
      if (st && typeof st.connections === 'object') return st
    } catch { /* none */ }
    return { connections: {} }
  }

  persist(): void {
    const prev = this.readState()
    const connections: Record<string, RejoinEntry> = {}
    const now = this.now()
    for (const s of this.sessions.values()) if (!s.left && s.conn) connections[s.guildId] = { channel_id: s.channelId, joined_at: s.joinedAt, alive_at: now }
    try { mkdirSync(this.deps.stateDir, { recursive: true, mode: 0o700 }) } catch {}
    this.writeJson(this.stateFile, { connections, rejoin_attempted_at: prev.rejoin_attempted_at ?? null })
  }

  /** Called once the gateway is ready: retention, the digest, and the restart rejoin rule. */
  async onReady(): Promise<void> {
    const pr = this.qa.prune()
    if (pr.records || pr.audio) this.deps.log(`voice QA prune: ${pr.records} records, ${pr.audio} audio files`)
    this.repeats.push(this.timers.setRepeat(() => { this.qa.prune() }, 24 * 3_600_000))
    if (this.config.digest) this.repeats.push(this.timers.setRepeat(() => { void this.maybeDigest() }, 15 * 60_000))
    const st = this.readState()
    const entries = Object.entries(st.connections ?? {})
    if (entries.length === 0) return
    const now = this.now()
    for (const [guildId, e] of entries) {
      const d = rejoinDecision(e, st.rejoin_attempted_at, now)
      if (d !== 'rejoin') {
        this.voiceEvent(e.channel_id, 'not_rejoined', `was in <#${e.channel_id}> before a restart; not rejoining (${d === 'stale' ? 'more than 10 min ago' : 'a rejoin was already attempted in the last 30 min'})`)
        continue
      }
      // The marker goes to disk BEFORE the attempt: a crash inside the join cannot become a loop.
      this.writeJson(this.stateFile, { connections: st.connections, rejoin_attempted_at: now })
      try {
        const r = await this.join(e.channel_id, 'rejoin')
        this.voiceEvent(e.channel_id, 'rejoined', `rejoined <#${e.channel_id}> after a restart (guild ${guildId}): ${r}`)
      } catch (err) {
        this.voiceEvent(e.channel_id, 'rejoin_failed', `could not rejoin <#${e.channel_id}> after a restart: ${(err as Error).message}`)
      }
    }
    this.persist()
  }

  async maybeDigest(): Promise<boolean> {
    if (!this.config.digest || !this.deps.discord.ownerId()) return false
    const now = new Date(this.now())
    const day = now.toISOString().slice(0, 10)
    if (now.getUTCHours() < 13) return false                     // ~09:00 ET
    if (this.usage.last_digest === day) return false
    this.usage.digest_started ??= day
    const started = Date.parse(`${this.usage.digest_started}T00:00:00Z`)
    if (this.now() - started > this.config.digestDays * 86_400_000) return false
    const text = buildDigest(this.qa.readAll(), this.now() - 86_400_000, this.now())
    const ok = await this.deps.discord.dmOwner(text)
    if (ok) { this.usage.last_digest = day; this.writeJson(this.usageFile, this.usage) }
    return ok
  }

  // ── hooks from server.ts ──────────────────────────────────────────────────────────────────────────

  isActiveVoiceChannel(chatId: string): boolean {
    return [...this.sessions.values()].some(s => s.channelId === chatId && !s.left)
  }

  /** Any delivered inbound text message: time and channel only (for the "unprompted" flag). */
  noteInbound(chatId: string): void {
    if (this.sessions.size === 0) return
    this.qa.write('inbound', { chat_id: chatId })
  }

  /** A `reply` (or other send) that answers a voice utterance or goes into an active voice channel. */
  noteReply(r: { tool: string; chatId: string; text: string; voiceReplyTo: string | null }): void {
    let s = r.voiceReplyTo ? [...this.sessions.values()].find(x => x.channelId === voiceIdChannel(r.voiceReplyTo!)) : undefined
    s ??= [...this.sessions.values()].find(x => x.channelId === r.chatId)
    if (s) { s.noteResponse({ tool: r.tool, text: r.text, inReplyTo: r.voiceReplyTo, channel: r.chatId }); return }
    if (r.voiceReplyTo) {
      // The session is gone (left, restarted) but the link is still worth recording.
      this.qa.write('response', { response_id: `r_${this.ids.boot}_${++this.respSeq}`, tool: r.tool, text: r.text, in_reply_to: r.voiceReplyTo, linked: 'explicit', channel: r.chatId, ms_from_utterance_end: null })
    }
  }

  async onVoiceStateUpdate(userId: string, fromChannel: string | null, toChannel: string | null): Promise<void> {
    if (fromChannel === toChannel) return
    for (const s of this.sessions.values()) if (s.channelId === toChannel) await s.onUserJoined(userId)
  }

  /** Process exit: leave every channel but KEEP voice.json, so a restart within 10 min rejoins. */
  async shutdown(): Promise<void> {
    for (const r of this.repeats) this.timers.clearRepeat(r)
    const keep = this.readState()
    await Promise.all([...this.sessions.values()].map(s => s.leave('shutdown', { silent: true })))
    this.writeJson(this.stateFile, keep)
  }
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' ? v : undefined
}

function p50(xs: number[]): string {
  if (!xs.length) return 'n/a'
  const s = [...xs].sort((a, b) => a - b)
  return String(Math.round(s[Math.floor(s.length / 2)]!))
}

