/**
 * The narrow interfaces between the voice logic and the outside world.
 *
 * VoiceLib / VConn / VMixer: the subset of @discordjs/voice the session uses, wrapped by adapter.ts.
 * DiscordSide: what the session needs from discord.js and from server.ts (post a message, notify Claude,
 * read access and dunk state). Both are injected, so session.ts and runtime.ts run under test against
 * fakes, and so a later move to a sidecar process (plan §2.1) replaces adapter.ts, not the logic.
 */

import type { Readable } from 'stream'
import type { GroupPolicyLike } from '../lib'
import type { DunkLike } from './access'
import type { Effects } from './effects'
import type { PacketDecoder } from './vad'

export type ConnStatus = 'signalling' | 'connecting' | 'ready' | 'disconnected' | 'destroyed'

/** A per-user receive stream: emits Opus packets ('data'), then 'end'/'close'; 'error' on a decrypt failure that destroyed it. */
export interface VReceiveStream {
  on(ev: 'data', cb: (pkt: Buffer) => void): unknown
  on(ev: 'error', cb: (e: Error) => void): unknown
  once(ev: 'end' | 'close', cb: () => void): unknown
  destroy(): void
}

export interface VConn {
  status(): ConnStatus
  /** `detail`: why, when the library knows (a close code, or the reason it gives for 'disconnected'). */
  onStatus(cb: (to: ConnStatus, from: ConnStatus, detail?: string) => void): void
  onError(cb: (e: Error) => void): void
  /** The library emits 'start' synchronously before it routes the same packet: subscribe INSIDE this callback. */
  onSpeakingStart(cb: (userId: string) => void): void
  onSpeakingEnd(cb: (userId: string) => void): void
  /** Subscribe to one user, ending after `silenceMs` of silence. Returns the existing stream if one is open. */
  subscribe(userId: string, silenceMs: number): VReceiveStream
  /** True when received packets are decrypted end to end (transport ready AND the DAVE session ready). */
  receiveReady(): boolean
  /** The channel the library believes it is in: it rewrites this when the bot is MOVED (joinConfig.channelId). */
  channelId(): string | null
  attachMixer(m: VMixer): void
  destroy(): void
}

export interface VResource {
  /** Milliseconds of this resource played so far. */
  playbackMs(): number
}

/** How a sound is played; all of it can change while it plays. */
export type Mix = { volume: number; speed: number; effects?: Effects }

/** One track of the mixer. */
export interface VPlayer {
  /** Play raw PCM (48 kHz stereo s16le), replacing what this track plays. */
  play(pcm: Readable, mix?: Mix): VResource
  /** Change what is playing now, from the next 20 ms on. */
  adjust(mix: Mix): void
  /** Reports idle synchronously when something was playing or buffering. */
  stop(): void
  status(): 'idle' | 'buffering' | 'playing' | 'autopaused'
  onPlaying(cb: () => void): void
  onIdle(cb: () => void): void
  onError(cb: (e: Error) => void): void
}

/** What a connection plays: the two tracks mixed, so speech is heard over sounds and each stops on its own. */
export interface VMixer {
  readonly speech: VPlayer
  readonly sounds: VPlayer
  close(): void
}

export interface VoiceLib {
  join(opts: { guildId: string; channelId: string; adapterCreator: unknown }): VConn
  createMixer(): VMixer
  /** A fresh Opus decoder for one speaker's level metering, or null if none loads (then every packet counts as voice). */
  createDecoder(): PacketDecoder | null
  /** Resolves true once `conn` is in one of `statuses`, false after `ms`. */
  waitStatus(conn: VConn, statuses: ConnStatus[], ms: number): Promise<boolean>
}

export type VoiceChannelInfo = {
  id: string
  guildId: string
  name: string
  kind: 'voice' | 'stage' | 'other'
  adapterCreator: unknown
  /** Permission names the bot lacks there, of ViewChannel / Connect / Speak / SendMessages. */
  missingPerms: string[]
}

export type AccessLike = {
  groups?: Record<string, GroupPolicyLike> | null
  guilds?: Record<string, GroupPolicyLike> | null
}

export type Health = { quota_alarm: boolean; logged_out: boolean }

export interface DiscordSide {
  botUserId(): string
  /** username, global display name, and (with a guild) the bot's display name THERE (its nickname, if any). */
  botNames(guildId?: string): { username: string; displayName: string | null; guildName?: string | null }
  voiceChannel(channelId: string): Promise<VoiceChannelInfo | null>
  /** User ids with a voice state in that channel (from guild.voiceStates, not the member cache). */
  presentUserIds(guildId: string, channelId: string): string[]
  /** Their mic and headphones right now, by themselves or by a moderator: "muted", "deafened" (hears nothing), or null. */
  audioState(guildId: string, userId: string): 'muted' | 'deafened' | null
  /** Bot-ness, from cache or users.fetch. undefined = not known yet (cacheOnly). */
  isBot(userId: string): Promise<boolean>
  isBotCached(userId: string): boolean | undefined
  username(userId: string): string
  /** Humans of that server this process knows of, with their names there (username, display name or nickname). Never the
   *  full member list: only who has a voice state, has spoken where the bot can read, or is in its username cache. */
  knownPeople(guildId: string): { id: string; names: string[] }[]
  /** Look the bot's known users up in that server, at most once an hour, so knownPeople() has them after a restart. */
  primePeople(guildId: string): Promise<void>
  /** Post into the voice channel's text chat (or any allowed channel); only `mentionIds` may ping. Logged with voice:true. */
  postText(channelId: string, text: string, mentionIds?: string[]): Promise<string>
  /** Deliver a channel notification to Claude. Resolves false if it could not be handed over. */
  notify(content: string, meta: Record<string, string>): Promise<boolean>
  dmOwner(text: string): Promise<boolean>
  ownerId(): string | null
  dunk(channelId: string): DunkLike
  loadAccess(): AccessLike
  health(): Health
  /** server.ts assertSendable: refuses the channel state dir. */
  assertSendable(path: string): void
}
