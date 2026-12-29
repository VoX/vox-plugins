/**
 * The voice runtime: one per process, created by server.ts ONLY when DISCORD_VOICE=1 (by dynamic import,
 * so with the flag off none of this, and none of @discordjs/voice's native DAVE module, is ever loaded).
 *
 * Owns: the sessions (one per guild), the six tools, the /voice command, opt-outs, the shared STT queue,
 * the daily cap, the QA log and its retention, the restart/rejoin marker, the turn observer and the digest.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'fs'
import { join } from 'path'
import { QaLog } from './qa'
import { VoiceIdAllocator, voiceIdChannel } from './ids'
import { resolveVoicePolicy } from './access'
import { ensureQaDir, type VoiceConfig } from './config'
import { VoiceSession, type NoticeEntry, type SessionCtx, type SttJob, type TrackName } from './session'
import { describeEffects } from './effects'
import { VOICE_TOOL_DEFS, VOICE_TOOL_NAMES } from './tools'
import { TurnObserver } from './turns'
import { buildDigest } from './report'
import { downloadPlayUrl } from './media'
import type { FetchLike } from './gemini'
import type { DiscordSide, VoiceLib } from './types'

export const STT_CONCURRENCY = 3
/** One speaker may use at most this share of the daily transcription cap (one open mic cannot use it all). */
export const USER_CAP_SHARE = 0.4
/** Inbound text messages are remembered this long, so the request that led to a join is in the QA log. */
export const INBOUND_MEMORY_MS = 120_000
/** One person's /voice forget rewrites the whole log: at most once per this long. */
export const FORGET_COOLDOWN_MS = 10 * 60_000
export const REJOIN_MAX_AGE_MS = 10 * 60_000
export const REJOIN_COOLDOWN_MS = 30 * 60_000
/** A connection this old at a CLEAN exit proves the last rejoin was fine, so the next start may rejoin at once. */
export const REJOIN_PROVEN_MS = 2 * 60_000

/**
 * Waits before each try to get back in after a dropped connection. Only for a connection that had held for
 * REJOIN_PROVEN_MS: a moderator's Disconnect looks exactly like a drop (close 4014), so being put out again that soon
 * after coming back means "stay out".
 */
export const RECONNECT_DELAYS = [5_000, 30_000, 120_000]

export type RejoinEntry = { channel_id: string; joined_at: number; alive_at: number }
export type VoiceState = { connections: Record<string, RejoinEntry>; rejoin_attempted_at?: number | null }

/**
 * Plan §2.8: on start, rejoin only if the connection was alive < 10 min ago AND no rejoin was attempted
 * in the last 30 min. The attempt marker is written BEFORE the rejoin, so a native crash during the join
 * cannot loop: the next start sees the marker and stays out. A clean exit after REJOIN_PROVEN_MS connected clears it
 * (a deliberate restart is not a crash loop); anything that restarts faster than that still meets the cooldown.
 */
export function rejoinDecision(e: RejoinEntry, attemptedAt: number | null | undefined, now: number): 'rejoin' | 'stale' | 'cooldown' {
  if (now - e.alive_at >= REJOIN_MAX_AGE_MS) return 'stale'
  if (attemptedAt && now - attemptedAt < REJOIN_COOLDOWN_MS) return 'cooldown'
  return 'rejoin'
}

/** voice_ignore: until when (null = until undone), why, and whom, for voice_status. */
type Ignore = { until: number | null; reason: string; name: string }
const IGNORE_DEFAULT_MIN = 60
const IGNORE_MAX_MIN = 30 * 24 * 60
const SNOWFLAKE = /^\d{15,21}$/

export type RuntimeDeps = {
  config: VoiceConfig
  lib: VoiceLib
  discord: DiscordSide
  fetch: FetchLike
  /** Where voice.json (the rejoin marker) and optouts.json live. Defaults to config.stateDir (outside every git work tree). */
  stateDir?: string
  presenceFile: string | null
  /** voice_play URL download (tests inject one; the default fetches with the connect-time address check). */
  downloadUrl?: (url: string) => Promise<Buffer>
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

type Usage = { day: string; ms: number; by_user?: Record<string, number>; digest_started?: string; last_digest?: string }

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
  /** Whom the assistant has chosen not to hear (voice_ignore), and until when (null = until it says otherwise). */
  private ignores = new Map<string, Ignore>()
  private noticeShown = new Map<string, NoticeEntry>()
  /** Set when optouts.json could not be read: nobody is listened to until the owner fixes it. */
  private optoutsBroken: string | null = null
  private forgetAt = new Map<string, number>()
  private stateDirPath: string
  private sttQueue: SttJob[] = []
  private sttRunning = 0
  private usage: Usage
  private turns: TurnObserver | null
  private stateFile: string
  private optoutFile: string
  private ignoreFile: string
  private usageFile: string
  private repeats: unknown[] = []
  /** Guilds whose dropped connection is being mended. Deleting an entry cancels it. */
  private reconnecting = new Map<string, { channelId: string }>()
  private recentInbound: Array<{ at: number; chat_id: string }> = []

  constructor(deps: RuntimeDeps) {
    this.deps = deps
    this.config = deps.config
    this.now = deps.now ?? Date.now
    this.timers = deps.timers ?? realTimers
    const dir = ensureQaDir(deps.config.qaDir)
    this.qa = new QaLog({ dir, days: deps.config.qaDays, audioDays: deps.config.qaAudioDays, now: this.now, onError: deps.log })
    // NOT the bot's channel state dir (inside a git work tree for tinyclaw, plan §1), and NOT the QA dir:
    // deleting transcripts must never delete who opted out.
    this.stateDirPath = ensureQaDir(deps.stateDir ?? deps.config.stateDir, 'state', 'DISCORD_VOICE_STATE_DIR')
    this.stateFile = join(this.stateDirPath, 'voice.json')
    this.optoutFile = join(this.stateDirPath, 'optouts.json')
    this.ignoreFile = join(this.stateDirPath, 'ignored.json')
    this.usageFile = join(dir, 'usage.json')
    this.loadOptouts(join(dir, 'optouts.json'))
    this.loadIgnores()
    this.usage = this.readUsage()
    this.turns = deps.presenceFile ? new TurnObserver(deps.presenceFile, () => deps.discord.health().quota_alarm, this.now) : null
  }

  /**
   * Opt-outs FAIL CLOSED. A file that exists but does not parse is moved to optouts.json.corrupt and, while
   * that file exists, nobody is listened to (joins are speak-only) — the owner recovers the ids and deletes it.
   * An opt-out file left in the QA dir by an older version is migrated.
   */
  private loadOptouts(legacy: string): void {
    const corrupt = `${this.optoutFile}.corrupt`
    if (!existsSync(this.optoutFile) && existsSync(legacy)) { try { copyFileSync(legacy, this.optoutFile) } catch (e) { this.deps.log(`voice: migrating opt-outs failed: ${(e as Error).message}`) } }
    if (existsSync(this.optoutFile)) {
      try {
        const list = JSON.parse(readFileSync(this.optoutFile, 'utf8')) as unknown
        if (!Array.isArray(list) || !list.every(u => typeof u === 'string')) throw new Error('not a list of user ids')
        for (const u of list as string[]) this.optouts.add(u)
      } catch (e) {
        const msg = `voice: ${this.optoutFile} is unreadable (${(e as Error).message}); moved to ${corrupt}. NOT LISTENING anywhere until the owner restores the opt-outs and deletes that file.`
        try { if (!existsSync(corrupt)) renameSync(this.optoutFile, corrupt) } catch {}
        this.deps.log(msg)
        this.qa.write('error', { component: 'optouts', code: msg })
      }
    }
    if (existsSync(corrupt)) this.optoutsBroken = `opt-outs could not be read (${corrupt} exists); not listening until the owner fixes it`
  }

  // ── tools ─────────────────────────────────────────────────────────────────────────────────────────

  get toolDefs() { return VOICE_TOOL_DEFS }
  handles(name: string): boolean { return VOICE_TOOL_NAMES.has(name) }

  /** Every voice tool call; a refused or failed one leaves an `error` record (the QA trail of a non-answer). */
  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    try {
      return await this.callToolInner(name, args)
    } catch (e) {
      this.qa.write('error', { component: 'tool', tool: name, in_reply_to: typeof args.in_reply_to === 'string' ? args.in_reply_to : null, code: String((e as Error)?.message ?? e).slice(0, 300) })
      throw e
    }
  }

  private async callToolInner(name: string, args: Record<string, unknown>): Promise<string> {
    switch (name) {
      case 'voice_join': return this.join(String(args.channel_id ?? ''), 'join')
      case 'voice_leave': {
        const g = str(args.guild_id)
        const mending = [...this.reconnecting].filter(([id]) => !this.sessions.has(id) && (g ? id === g : this.sessions.size === 0))
        if (mending.length) {
          for (const [id] of mending) this.reconnecting.delete(id)
          this.persist()
          return `stopped trying to get back into ${mending.map(([, r]) => `<#${r.channelId}>`).join(', ')}`
        }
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
        return s.play({ path: str(args.path), url: str(args.url), volume: args.volume as number | undefined, speed: args.speed as number | undefined, effects: args.effects, next: args.next === true, interrupt: args.interrupt === true, inReplyTo: str(args.in_reply_to), toUserId: str(args.to_user_id) })
      }
      case 'voice_adjust': return this.pick(args.guild_id as string | undefined, undefined).adjust({ volume: args.volume ?? undefined, speed: args.speed ?? undefined, effects: args.effects ?? undefined })
      case 'voice_stop': {
        const s = this.pick(args.guild_id as string | undefined, undefined)
        const what = args.what ?? 'all'
        if (what === 'sound') return s.skip()
        if (what !== 'all' && what !== 'speech' && what !== 'sounds') throw new Error(`what must be "sound", "sounds", "speech" or "all", got ${JSON.stringify(what)}`)
        return `stopped${what === 'all' ? '' : ` ${what}`}; cleared ${s.stop('voice_stop', what === 'all' ? undefined : what)}`
      }
      case 'voice_ignore': return this.ignore(args)
      default: throw new Error(`unknown voice tool ${name}`)
    }
  }

  /**
   * The session a call is about: by guild_id, else by the channel of an in_reply_to id, else the only one.
   * An in_reply_to whose channel is not a current session is REFUSED, never sent to "the only other session":
   * that would speak an answer in a different server.
   */
  private pick(guildId?: string, inReplyTo?: string): VoiceSession {
    if (guildId) {
      const s = this.sessions.get(guildId)
      if (!s) throw new Error(`not in a voice channel in guild ${guildId}`)
      return s
    }
    if (inReplyTo) {
      const ch = voiceIdChannel(inReplyTo)
      if (!ch) throw new Error(`in_reply_to must be a v-… voice message id, got ${JSON.stringify(inReplyTo)}`)
      const s = [...this.sessions.values()].find(x => x.channelId === ch && !x.left)
      if (s) return s
      throw new Error(`that message came from <#${ch}>, and I am not in that voice channel now — not speaking it anywhere else`)
    }
    const all = [...this.sessions.values()]
    if (all.length === 1) return all[0]!
    if (all.length === 0) throw new Error('not in any voice channel — voice_join first')
    throw new Error(`in ${all.length} voice channels; pass guild_id (${all.map(s => `${s.guildId} → <#${s.channelId}>`).join(', ')})`)
  }

  keyConfigured(): boolean {
    return this.config.keyFile !== null && existsSync(this.config.keyFile)
  }

  async join(channelId: string, reason: string, opts: { reconnect?: boolean } = {}): Promise<string> {
    if (!/^\d{17,20}$/.test(channelId)) throw new Error('channel_id must be a channel snowflake')
    const info = await this.deps.discord.voiceChannel(channelId)
    if (!info) throw new Error(`channel ${channelId} not found, or not one I can see`)
    if (info.kind === 'stage') throw new Error('stage channels are not supported (v1 joins voice channels only)')
    if (info.kind !== 'voice') throw new Error(`<#${channelId}> is not a voice channel`)
    const policy = resolveVoicePolicy(this.deps.discord.loadAccess(), { id: channelId, isThread: false, guildId: info.guildId }, this.config.deliver)
    if (!policy) throw new Error(`voice is not enabled for <#${channelId}> — the owner turns it on with /access (voice:true) or voice.enabled in access.json`)
    if (info.missingPerms.length) throw new Error(`missing permissions in <#${channelId}>: ${info.missingPerms.join(', ')}`)
    const existing = this.sessions.get(info.guildId)
    if (existing && !existing.left) {
      if (existing.channelId === channelId) return `already in <#${channelId}>`
      throw new Error(`already in <#${existing.channelId}> in this server (one connection per server) — voice_leave first`)
    }
    if (policy.settings.context) this.deps.log('voice: voice.context is set but context lines are not built (decision 4: off); ignoring')
    const wantsListen = policy.settings.deliver !== 'off'
    const listen = wantsListen && this.keyConfigured() && !this.optoutsBroken
    // An explicit join replaces a mend in progress for this server.
    if (!opts.reconnect) this.reconnecting.delete(info.guildId)
    const s = new VoiceSession(this.ctx(), { guildId: info.guildId, channelId, name: info.name }, policy)
    this.sessions.set(info.guildId, s)
    // The text that asked for this join (it arrived before any session existed) goes into the log now, so
    // the first answer is not flagged "unprompted".
    const cutoff = this.now() - INBOUND_MEMORY_MS
    for (const i of this.recentInbound) if (i.at >= cutoff) this.qa.write('inbound', { chat_id: i.chat_id, at: new Date(i.at).toISOString() })
    this.recentInbound = []
    let out: string
    try {
      out = await s.start(info.adapterCreator, { listen, reason, reconnect: opts.reconnect })
    } catch (e) {
      // Whatever went wrong, no half-joined session stays behind ("already in", "not connected").
      if (!s.left) await s.leave('join_failed', { silent: true }).catch(() => {})
      if (this.sessions.get(info.guildId) === s) this.sessions.delete(info.guildId)
      this.persist()
      throw e
    }
    this.turns?.start(r => this.qa.write('turn', r), this.timers)   // idempotent
    if (wantsListen && !listen) out += `\n(not listening: ${this.optoutsBroken ?? 'no Gemini key file — set DISCORD_VOICE_KEY_FILE'})`
    return out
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
      ignored: u => this.isIgnored(u),
      capReached: () => this.capReached(),
      userCapReached: u => this.userCapReached(u),
      addUsage: (u, ms) => this.addUsage(u, ms),
      keyConfigured: () => this.keyConfigured(),
      downloadUrl: this.deps.downloadUrl ?? (url => downloadPlayUrl(url)),
      enqueueStt: job => { this.sttQueue.push(job); this.drainStt() },
      uttId: () => `u_${this.ids.boot}_${++this.uttSeq}`,
      respId: () => `r_${this.ids.boot}_${++this.respSeq}`,
      noticeShown: this.noticeShown,
      scratchDir: join(this.stateDirPath, 'tmp'),
      deliveryHealth: () => ({ ...this.deps.discord.health(), ...(this.turns?.health() ?? { turn_running: null, last_stop_at: null }) }),
      voiceEvent: (ch, kind, text, who) => this.voiceEvent(ch, kind, text, who),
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
      // A job of a session that has since left never calls STT (its run() records dropped:left).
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
    if (this.usage.day !== this.today()) { this.usage = { ...this.usage, day: this.today(), ms: 0, by_user: {} }; this.writeJson(this.usageFile, this.usage) }
    return this.usage.ms >= this.config.dailyMinutes * 60_000
  }

  /** One speaker's share of the cap is spent: their speech is not transcribed for the rest of the day. */
  userCapReached(userId: string): boolean {
    this.capReached()
    return (this.usage.by_user?.[userId] ?? 0) >= this.config.dailyMinutes * 60_000 * USER_CAP_SHARE
  }

  private addUsage(userId: string, ms: number): void {
    this.capReached()
    this.usage.ms += ms
    this.usage.by_user ??= {}
    this.usage.by_user[userId] = (this.usage.by_user[userId] ?? 0) + ms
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
    this.dropUser(userId, 'dropped:optout_midway')
    return !had
  }

  private dropUser(userId: string, outcome: string): void {
    for (const s of this.sessions.values()) s.dropUser(userId, outcome)
    const keep: SttJob[] = []
    for (const j of this.sttQueue) { if (j.userId === userId) j.drop(outcome); else keep.push(j) }
    this.sttQueue = keep
  }

  optin(userId: string): boolean {
    const had = this.optouts.delete(userId)
    if (had) this.writeJson(this.optoutFile, [...this.optouts])
    return had
  }

  isOptedOut(userId: string): boolean { return this.optouts.has(userId) }

  // ── voice_ignore ──────────────────────────────────────────────────────────────────────────────────

  /** Unreadable means nobody is ignored: unlike an opt-out this is a convenience, and hearing somebody again is the safe mistake. */
  private loadIgnores(): void {
    if (!existsSync(this.ignoreFile)) return
    try {
      const list = JSON.parse(readFileSync(this.ignoreFile, 'utf8')) as Record<string, Partial<Ignore>>
      if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('not an object')
      for (const [id, e] of Object.entries(list)) {
        if (!SNOWFLAKE.test(id) || !e || !(e.until === null || typeof e.until === 'number')) continue
        this.ignores.set(id, { until: e.until, reason: typeof e.reason === 'string' ? e.reason : '', name: typeof e.name === 'string' ? e.name : id })
      }
    } catch (e) { this.deps.log(`voice: ${this.ignoreFile} is unreadable (${(e as Error).message}); nobody is ignored`) }
  }

  isIgnored(userId: string): boolean {
    const e = this.ignores.get(userId)
    return e !== undefined && (e.until === null || this.now() < e.until)
  }

  private ignore(args: Record<string, unknown>): string {
    const id = String(args.user_id ?? '').trim().replace(/^<@!?(\d+)>$/, '$1')
    if (!SNOWFLAKE.test(id)) throw new Error(`user_id must be a Discord user id, got ${JSON.stringify(args.user_id)}; voice_status and the messages say who is who`)
    if (id === this.deps.discord.botUserId()) throw new Error('that is you')
    const name = this.deps.discord.username(id)
    if (args.on === false) {
      const was = this.isIgnored(id)
      this.ignores.delete(id)
      this.saveIgnores()
      for (const s of this.sessions.values()) s.heardAgain(id)
      if (was) this.qa.write('session', { reason: 'ignore_off' })
      return (was ? `you hear ${name} again` : `you were not ignoring ${name}`) + (this.optouts.has(id) ? ' (but they have opted out themselves: that stands)' : '')
    }
    const { minutes, permanent } = args
    if (permanent === true && minutes !== undefined && minutes !== null) throw new Error('either minutes or permanent, not both')
    const m = minutes ?? IGNORE_DEFAULT_MIN
    if (typeof m !== 'number' || !Number.isFinite(m) || m < 1 || m > IGNORE_MAX_MIN) throw new Error(`minutes must be 1 to ${IGNORE_MAX_MIN}, got ${JSON.stringify(minutes)}; for longer use permanent: true`)
    const until = permanent === true ? null : this.now() + Math.round(m * 60_000)
    this.ignores.set(id, { until, reason: typeof args.reason === 'string' ? args.reason.replace(/\s+/g, ' ').trim().slice(0, 200) : '', name })
    this.saveIgnores()
    this.dropUser(id, 'dropped:ignored')
    this.qa.write('session', { reason: 'ignore_on' })
    return `you no longer hear ${name} in any voice channel, ${until === null ? 'until you call voice_ignore with on: false' : `until ${this.clock(until)}`}. Everyone else is still heard. They have not been told, and can still write to you.`
  }

  /** Those that have run out are forgotten here, so the file does not grow. */
  private saveIgnores(): void {
    for (const id of [...this.ignores.keys()]) if (!this.isIgnored(id)) this.ignores.delete(id)
    this.writeJson(this.ignoreFile, Object.fromEntries(this.ignores))
  }

  private clock(at: number): string {
    return `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC (in ${Math.max(1, Math.round((at - this.now()) / 60_000))} min)`
  }

  /** The /voice slash command. Anyone may run it; it only ever acts on the caller. */
  async slash(userId: string, action: string, guildId: string | null): Promise<string> {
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
        // One rewrite of the whole log per person per 10 minutes is plenty; it also caps what anyone can make
        // the bot do by spamming the command.
        const last = this.forgetAt.get(userId)
        if (last !== undefined && this.now() - last < FORGET_COOLDOWN_MS) {
          return `you ran /voice forget ${Math.max(1, Math.round((this.now() - last) / 60_000))} min ago; try again in ${Math.ceil((FORGET_COOLDOWN_MS - (this.now() - last)) / 60_000)} min.`
        }
        this.forgetAt.set(userId, this.now())
        const r = await this.qa.forget(userId)
        // The daily-cap bookkeeping names them too.
        if (this.usage.by_user && userId in this.usage.by_user) { delete this.usage.by_user[userId]; this.writeJson(this.usageFile, this.usage) }
        // A trace that a forget happened — counts only, never who.
        this.qa.write('forget', { records: r.records, scrubbed: r.scrubbed, audio: r.audio, reports: r.reports })
        return `deleted ${r.records} QA record${r.records === 1 ? '' : 's'} and ${r.audio} audio file${r.audio === 1 ? '' : 's'} about you, ` +
          `removed your id from ${r.scrubbed} other record${r.scrubbed === 1 ? '' : 's'}, and deleted ${r.reports} saved QA report${r.reports === 1 ? '' : 's'}. ` +
          "Anything you said TO the bot that was delivered to it is also in its Claude session history and that history's backups, which /voice forget cannot reach."
      }
      case 'status': {
        const s = guildId ? this.sessions.get(guildId) : undefined
        const where = s ? `I'm in <#${s.channelId}> here, listening: ${s.listening ? s.listenMode : 'off'}.` : "I'm not in a voice channel in this server."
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
    for (const [id, r] of this.reconnecting) if (!this.sessions.has(id)) lines.push(`the connection to <#${r.channelId}> dropped; trying to get back in`)
    for (const s of this.sessions.values()) {
      const track = (t: TrackName) => { const q = s.trackInfo(t); return `${q.current ?? '(nothing)'}${q.mix ? ` at volume ${q.mix.volume}, speed ${q.mix.speed}${q.mix.effects ? `, ${describeEffects(q.mix.effects)}` : ''}` : ''}${q.queued ? ` (+${q.queued} queued${t === 'sounds' ? `: ${q.next.join(', ')}` : ''})` : ''}` }
      const present = s.humansPresent().map(u => s.labelled(u))
      lines.push(
        `<#${s.channelId}> (guild ${s.guildId}) — joined ${Math.round((this.now() - s.joinedAt) / 60_000)} min ago; listening: ${s.listening ? s.listenMode : 'off'}`,
        `  present: ${present.length ? present.join(', ') : '(nobody)'}`,
        `  saying: ${track('speech')}; playing: ${track('sounds')}`,
        `  latency: first audio p50 ${p50(s.recentFirstAudio)} ms; STT p50 ${p50(s.recentStt)} ms`,
        ...(s.recentErrors.length ? [`  recent errors:`, ...s.recentErrors.slice(-3).map(e => `    ${e}`)] : []),
      )
    }
    const ignored = [...this.ignores].filter(([id]) => this.isIgnored(id))
    if (ignored.length) lines.push(`ignored by you (voice_ignore): ${ignored.map(([id, e]) => `${e.name} [${id}] ${e.until === null ? 'until you undo it' : `until ${this.clock(e.until)}`}${e.reason ? `: ${e.reason}` : ''}`).join('; ')}`)
    lines.push(`transcribed today: ${this.minutesToday()} of ${this.config.dailyMinutes} min; opted out: ${this.optouts.size}; STT queue: ${this.sttQueue.length} (+${this.sttRunning} running)`)
    if (!this.keyConfigured()) lines.push('Gemini key file: NOT configured (DISCORD_VOICE_KEY_FILE) — no TTS, no listening')
    return lines.join('\n')
  }

  // ── events, ending, persistence ───────────────────────────────────────────────────────────────────

  /**
   * `who`: the event is about a person (joined, left). They go in event_user*, never in user/user_id: nobody SAID
   * anything, so it must not look like a message from them. And the QA log gets the kind only, not the name.
   */
  voiceEvent(channelId: string, kind: string, text: string, who?: { userId: string; user: string; present: number }): void {
    const meta: Record<string, string> = { chat_id: channelId, message_id: this.ids.next(channelId), user: 'voice', user_id: '', ts: new Date(this.now()).toISOString(), voice: '1', voice_event: kind,
      ...(who ? { event_user: who.user, event_user_id: who.userId, people_present: String(who.present) } : {}) }
    this.qa.write('session', { channel: channelId, reason: `event:${kind}`, ...(who ? {} : { text }) })
    void this.deps.discord.notify(`[voice event: ${kind}] ${text}`, meta).catch(e => this.deps.log(`voice event notify: ${e}`))
  }

  private onEnded(s: VoiceSession, reason: string): void {
    if (this.sessions.get(s.guildId) === s) this.sessions.delete(s.guildId)
    // Its queued speech never reaches STT.
    const keep: SttJob[] = []
    for (const j of this.sttQueue) { if (j.session === s) j.drop('dropped:left'); else keep.push(j) }
    this.sttQueue = keep
    if (this.sessions.size === 0) this.turns?.stop(this.timers)
    this.persist()
    if (reason === 'connection_lost' && this.now() - s.joinedAt >= REJOIN_PROVEN_MS) {
      void this.reconnect(s).catch(e => this.deps.log(`voice reconnect: ${e}`))
      return
    }
    // A failed try while mending is the loop's business, not news.
    if (reason === 'join_failed' && this.reconnecting.has(s.guildId)) return
    const drop = s.lastDrop ? ` (${s.lastDrop})` : ''
    const quiet = reason === 'voice_leave' || reason.endsWith(':silent') || reason === 'join_failed' || reason === 'shutdown'
    if (!quiet) {
      const why: Record<string, string> = {
        alone: 'nobody else was in the channel for 2 minutes', idle: 'nothing was said or played for 30 minutes',
        access_revoked: 'voice access for the channel was removed', connection_lost: `the voice connection dropped${drop} within ${REJOIN_PROVEN_MS / 60_000} minutes of joining, which is also what being disconnected by someone looks like; staying out`,
        connection_destroyed: 'the voice connection was destroyed',
        moved: 'someone moved me to another voice channel; I left rather than listen there without posting a notice',
      }
      this.voiceEvent(s.channelId, 'left', `left <#${s.channelId}>: ${why[reason] ?? reason}`)
    } else if (reason === 'join_failed') {
      this.voiceEvent(s.channelId, 'join_failed', `could not join <#${s.channelId}> after 3 attempts`)
    }
  }

  /** Get back into the channel after a drop, quietly; only giving up is reported. */
  private async reconnect(s: VoiceSession): Promise<void> {
    const me = { channelId: s.channelId }
    this.reconnecting.set(s.guildId, me)
    const mine = () => this.reconnecting.get(s.guildId) === me
    let last = ''
    for (const ms of RECONNECT_DELAYS) {
      await this.timers.sleep(ms)
      if (!mine()) return
      try {
        await this.join(s.channelId, 'reconnect', { reconnect: true })
        if (mine()) this.reconnecting.delete(s.guildId)
        return
      } catch (e) { last = (e as Error).message }
      if (!mine()) return
    }
    this.reconnecting.delete(s.guildId)
    this.voiceEvent(s.channelId, 'left', `left <#${s.channelId}>: the voice connection dropped${s.lastDrop ? ` (${s.lastDrop})` : ''} and ${RECONNECT_DELAYS.length} tries to get back in failed: ${last}`)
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
    try { mkdirSync(this.deps.stateDir ?? this.qa.dir, { recursive: true, mode: 0o700 }) } catch {}
    this.writeJson(this.stateFile, { connections, rejoin_attempted_at: prev.rejoin_attempted_at ?? null })
  }

  /** Called once the gateway is ready: retention, the digest, and the restart rejoin rule. */
  async onReady(): Promise<void> {
    // A failing prune (unwritable dir) is logged and retried daily; it must not stop the rejoin rule below.
    const prune = async () => {
      try {
        const pr = await this.qa.prune()
        if (pr.records || pr.audio || pr.reports) this.deps.log(`voice QA prune: ${pr.records} records, ${pr.audio} audio files, ${pr.reports} reports`)
      } catch (e) { this.deps.log(`voice QA prune failed: ${(e as Error).message}`) }
    }
    void prune()
    this.repeats.push(this.timers.setRepeat(() => { void prune() }, 24 * 3_600_000))
    if (this.config.digest) this.repeats.push(this.timers.setRepeat(() => { void this.maybeDigest().catch(e => this.deps.log(`voice digest: ${e}`)) }, 15 * 60_000))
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
    const text = buildDigest(await this.qa.recordsSince(this.now() - 86_400_000), this.now() - 86_400_000, this.now())
    const ok = await this.deps.discord.dmOwner(text)
    if (ok) { this.usage.last_digest = day; this.writeJson(this.usageFile, this.usage) }
    return ok
  }

  // ── hooks from server.ts ──────────────────────────────────────────────────────────────────────────

  isActiveVoiceChannel(chatId: string): boolean {
    return [...this.sessions.values()].some(s => s.channelId === chatId && !s.left)
  }

  /**
   * Any delivered inbound text message: time and channel only (for the "unprompted" flag). With no session it
   * is only remembered for 120 s, so the message that asks for a join can be logged when the join happens.
   */
  noteInbound(chatId: string): void {
    if (this.sessions.size === 0) {
      const now = this.now()
      this.recentInbound = this.recentInbound.filter(i => now - i.at < INBOUND_MEMORY_MS)
      this.recentInbound.push({ at: now, chat_id: chatId })
      if (this.recentInbound.length > 50) this.recentInbound.shift()
      return
    }
    this.qa.write('inbound', { chat_id: chatId })
  }

  /**
   * A `reply` (or other send) that answers a voice utterance or goes into an active voice channel. A reply
   * that quotes a REAL text message (realReplyTo) answers that message: it is never inferred to answer speech.
   */
  noteReply(r: { tool: string; chatId: string; text: string; voiceReplyTo: string | null; realReplyTo?: string | null }): void {
    let s = r.voiceReplyTo ? [...this.sessions.values()].find(x => x.channelId === voiceIdChannel(r.voiceReplyTo!)) : undefined
    s ??= [...this.sessions.values()].find(x => x.channelId === r.chatId)
    if (s) { s.noteResponse({ tool: r.tool, text: r.text, inReplyTo: r.voiceReplyTo, realReplyTo: r.realReplyTo ?? null, channel: r.chatId }); return }
    if (r.voiceReplyTo) {
      // The session is gone (left, restarted) but the link is still worth recording.
      this.qa.write('response', { response_id: `r_${this.ids.boot}_${++this.respSeq}`, tool: r.tool, text: r.text, in_reply_to: r.voiceReplyTo, linked: 'explicit', channel: r.chatId, ms_from_utterance_end: null })
    }
  }

  async onVoiceStateUpdate(userId: string, fromChannel: string | null, toChannel: string | null): Promise<void> {
    if (fromChannel === toChannel) return
    // The BOT was moved out of a session's channel (a moderator drag): the library follows it, but the
    // notice was posted in the old channel. Leave and say why, rather than listen where nobody was told.
    if (userId === this.deps.discord.botUserId()) {
      for (const s of [...this.sessions.values()]) {
        if (s.channelId === fromChannel && toChannel !== null && !s.left) await s.leave('moved')
      }
      return
    }
    for (const s of this.sessions.values()) {
      if (s.channelId === toChannel) s.onPresence(userId, true)
      else if (s.channelId === fromChannel) s.onPresence(userId, false)
    }
    for (const s of this.sessions.values()) if (s.channelId === toChannel) await s.onUserJoined(userId)
  }

  /** Process exit: leave every channel but KEEP voice.json, so a restart within 10 min rejoins. */
  async shutdown(): Promise<void> {
    for (const r of this.repeats) this.timers.clearRepeat(r)
    this.reconnecting.clear()
    const keep = this.readState()
    const live = [...this.sessions.values()].filter(s => !s.left)
    if (live.length > 0 && live.every(s => this.now() - s.joinedAt >= REJOIN_PROVEN_MS)) keep.rejoin_attempted_at = null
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

