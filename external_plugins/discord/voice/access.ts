/**
 * The `voice` access object (plan §2.6, §2.7) and the id-based lookups voice needs.
 *
 * `voice: { enabled, names, deliver, bargeIn, mirror, announce, context, qa, qaAudio }` sits on a
 * channel's `groups` entry or its guild's `guilds` entry in access.json. The lookup is the SAME one the
 * text gate uses (resolveChannelPolicy): a channel's own entry wins outright over its guild's, with no
 * merging of fields. So a voice channel that has its own `groups` entry without a `voice` key is NOT
 * voice-enabled even if its guild's entry is -- exactly as a channel entry overrides a guild's text policy.
 */

import { resolveChannelPolicy, type ChannelRef, type GroupPolicyLike } from '../lib'

export type DeliverMode = 'addressed' | 'all' | 'off'

export type VoiceSettings = {
  enabled: boolean
  /** Spoken names that count as addressing the bot. null = derive from the bot's username/display name. */
  names: string[] | null
  /**
   * 'addressed' = listen, deliver speech that names the bot (plus follow-ups). 'all' = deliver everything said,
   * no name needed (the notice says so). 'off' = speak only, never listen.
   */
  deliver: DeliverMode
  bargeIn: 'answered' | 'off'
  mirror: boolean
  announce: boolean
  /** Context lines (decision 4: off). Not built: `true` is reported as unsupported rather than silently honoured. */
  context: boolean
  qa: boolean
  qaAudio: boolean
}

export const VOICE_DEFAULTS: VoiceSettings = {
  enabled: false,
  names: null,
  deliver: 'addressed',
  bargeIn: 'answered',
  mirror: true,
  announce: false,
  context: false,
  qa: true,
  qaAudio: false,
}

const bool = (v: unknown, d: boolean) => (typeof v === 'boolean' ? v : d)

/**
 * Parse a raw `voice` object. Unknown or wrongly-typed fields fall back to their defaults, never to "on".
 * `deliverDefault` (DISCORD_VOICE_DELIVER) applies only where the entry has no `deliver` at all: an entry's own
 * value always wins, and an unrecognised one means 'addressed', not the bot-wide default.
 */
export function parseVoiceSettings(raw: unknown, deliverDefault: DeliverMode = VOICE_DEFAULTS.deliver): VoiceSettings {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ...VOICE_DEFAULTS }
  const r = raw as Record<string, unknown>
  const names = Array.isArray(r.names)
    ? r.names.filter((n): n is string => typeof n === 'string' && n.trim() !== '').map(n => n.trim())
    : null
  return {
    // Strictly `true`: a hand-edited "enabled": "yes" must not turn on a microphone.
    enabled: r.enabled === true,
    names: names && names.length > 0 ? names : null,
    deliver: r.deliver === undefined ? deliverDefault : r.deliver === 'off' || r.deliver === 'all' ? r.deliver : 'addressed',
    bargeIn: r.bargeIn === 'off' ? 'off' : 'answered',
    mirror: bool(r.mirror, VOICE_DEFAULTS.mirror),
    announce: bool(r.announce, VOICE_DEFAULTS.announce),
    context: r.context === true,
    qa: bool(r.qa, VOICE_DEFAULTS.qa),
    qaAudio: r.qaAudio === true,
  }
}

export type VoicePolicy = {
  settings: VoiceSettings
  /** The entry's allowFrom: whose speech is handled. Empty = everyone in the channel. */
  allowFrom: string[]
  source: 'channel' | 'guild'
  key: string
}

type AccessLike = { dmPolicy?: string; groups?: Record<string, GroupPolicyLike> | null; guilds?: Record<string, GroupPolicyLike> | null }

/** The voice policy for a voice channel, or null when voice is not enabled there. */
export function resolveVoicePolicy(access: AccessLike, ref: ChannelRef, deliverDefault?: DeliverMode): VoicePolicy | null {
  // dmPolicy "disabled" drops EVERYTHING, guild channels included (ACCESS.md): it is the kill switch for voice too.
  if (access.dmPolicy === 'disabled') return null
  const resolved = resolveChannelPolicy(access, ref)
  if (!resolved) return null
  const settings = parseVoiceSettings(resolved.policy.voice, deliverDefault)
  if (!settings.enabled) return null
  return { settings, allowFrom: resolved.policy.allowFrom ?? [], source: resolved.source, key: resolved.key }
}

/** Whose speech is handled: the entry's allowFrom, with the same "empty = everyone" rule as text. */
export function voiceSpeakerAllowed(policy: Pick<VoicePolicy, 'allowFrom'>, userId: string): boolean {
  return policy.allowFrom.length === 0 || policy.allowFrom.includes(userId)
}

export type DunkLike = { until: number | null; allow_mentions?: boolean } | null

/**
 * Id-based dunk decision for voice (the text path decides on a Message). A name match counts as a
 * mention for `allow_mentions`; a follow-up does not -- it is not the bot being named.
 */
export function voiceDunkVerdict(dunk: DunkLike, nameMatched: boolean): 'pass' | 'dunked' {
  if (!dunk) return 'pass'
  return dunk.allow_mentions && nameMatched ? 'pass' : 'dunked'
}
