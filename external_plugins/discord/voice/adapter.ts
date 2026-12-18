/**
 * The only file that touches @discordjs/voice and discord.js for voice. It wraps them into the narrow
 * interfaces in types.ts. A later move to a sidecar process (plan §2.1) replaces this file; session.ts and
 * runtime.ts do not change.
 *
 * @discordjs/voice is imported DYNAMICALLY (loadVoiceLib): its DAVE dependency loads a native module at
 * import, and that must happen only for a bot running with DISCORD_VOICE=1.
 */

import { ChannelType, PermissionFlagsBits, type Client } from 'discord.js'
import type * as DV from '@discordjs/voice'
import type { Readable } from 'stream'
import type { AccessLike, ConnStatus, DiscordSide, Health, VConn, VoiceLib, VPlayer } from './types'
import type { DunkLike } from './access'

const RAW = Symbol('raw')
type WithRaw<T, R> = T & { [RAW]: R }

/**
 * True when received packets are decrypted end to end. The library DAVE-decrypts a packet only when the
 * connection is Ready AND networking is Ready/Resuming AND (no DAVE session, or protocol 0, or the session is
 * ready); otherwise it passes the packet through still encrypted (@discordjs/voice 0.19.2 index.js:2108-2111,
 * :945-950). Those packets must be dropped, not written to an Ogg file.
 */
export function receiveReady(c: { state: unknown }): boolean {
  const st = c.state as { status?: string; networking?: { state?: { code?: number; dave?: { protocolVersion?: number; session?: { ready?: boolean } } } } }
  if (st.status !== 'ready') return false
  const ns = st.networking?.state
  if (!ns || (ns.code !== 4 && ns.code !== 5)) return false
  const dave = ns.dave
  if (!dave) return true
  return dave.protocolVersion === 0 || dave.session?.ready === true
}

export async function loadVoiceLib(): Promise<VoiceLib> {
  const V = await import('@discordjs/voice')
  const wrapConn = (c: DV.VoiceConnection): WithRaw<VConn, DV.VoiceConnection> => ({
    [RAW]: c,
    status: () => c.state.status as ConnStatus,
    onStatus: cb => { c.on('stateChange', (o, nw) => { if (o.status !== nw.status) cb(nw.status as ConnStatus, o.status as ConnStatus) }) },
    onError: cb => { c.on('error', cb) },
    onSpeakingStart: cb => { c.receiver.speaking.on('start', cb) },
    onSpeakingEnd: cb => { c.receiver.speaking.on('end', cb) },
    subscribe: (userId, silenceMs) => c.receiver.subscribe(userId, { end: { behavior: V.EndBehaviorType.AfterSilence, duration: silenceMs } }),
    receiveReady: () => receiveReady(c),
    attachPlayer: p => { c.subscribe((p as WithRaw<VPlayer, DV.AudioPlayer>)[RAW]) },
    destroy: () => { if (c.state.status !== V.VoiceConnectionStatus.Destroyed) c.destroy() },
  })
  return {
    join: ({ guildId, channelId, adapterCreator }) => wrapConn(V.joinVoiceChannel({
      guildId, channelId,
      adapterCreator: adapterCreator as DV.DiscordGatewayAdapterCreator,
      // The library's default is DEAF (index.js:2692-2697): no audio is received at all with it.
      selfDeaf: false,
      selfMute: false,
    })),
    createPlayer: () => {
      const p = V.createAudioPlayer({ behaviors: { noSubscriber: V.NoSubscriberBehavior.Pause } })
      const wrapped: WithRaw<VPlayer, DV.AudioPlayer> = {
        [RAW]: p,
        // Ogg Opus in, demuxed by prism's pure-JS demuxer: no Opus encoder/decoder is needed.
        play: (ogg: Readable) => {
          const r = V.createAudioResource(ogg, { inputType: V.StreamType.OggOpus })
          p.play(r)
          return { playbackMs: () => r.playbackDuration }
        },
        stop: () => { p.stop(true) },
        pause: () => { p.pause() },
        unpause: () => { p.unpause() },
        status: () => p.state.status as ReturnType<VPlayer['status']>,
        onPlaying: cb => { p.on(V.AudioPlayerStatus.Playing, () => cb()) },
        onIdle: cb => { p.on(V.AudioPlayerStatus.Idle, () => cb()) },
        onError: cb => { p.on('error', e => cb(e)) },
      }
      return wrapped
    },
    waitStatus: async (conn, statuses, ms) => {
      const raw = (conn as WithRaw<VConn, DV.VoiceConnection>)[RAW]
      if (statuses.includes(raw.state.status as ConnStatus)) return true
      try {
        await Promise.any(statuses.map(st => V.entersState(raw, st as DV.VoiceConnectionStatus, ms)))
        return true
      } catch {
        return statuses.includes(raw.state.status as ConnStatus)
      }
    },
  }
}

/** What server.ts supplies: its own send/notify/access helpers, so voice uses exactly the same gates. */
export type ServerHooks = {
  sendText(chatId: string, text: string, mentionIds: string[]): Promise<string>
  notify(content: string, meta: Record<string, string>): Promise<boolean>
  dmOwner(text: string): Promise<boolean>
  ownerId(): string | null
  dunk(chatId: string): DunkLike
  loadAccess(): AccessLike
  health(): Health
  assertSendable(path: string): void
}

const NEEDED = ['ViewChannel', 'Connect', 'Speak', 'SendMessages'] as const

export function makeDiscordSide(client: Client, hooks: ServerHooks): DiscordSide {
  const bots = new Map<string, boolean>()
  return {
    botUserId: () => client.user?.id ?? '',
    botNames: guildId => ({
      username: client.user?.username ?? 'bot',
      displayName: client.user?.globalName ?? null,
      guildName: guildId ? client.guilds.cache.get(guildId)?.members.me?.displayName ?? null : null,
    }),
    async voiceChannel(id) {
      const ch = await client.channels.fetch(id).catch(() => null)
      if (!ch || !('guild' in ch) || !ch.guild) return null
      const kind = ch.type === ChannelType.GuildVoice ? 'voice' : ch.type === ChannelType.GuildStageVoice ? 'stage' : 'other'
      const me = ch.guild.members.me ?? (await ch.guild.members.fetchMe().catch(() => null))
      const perms = me && 'permissionsFor' in ch ? ch.permissionsFor(me) : null
      const missingPerms = NEEDED.filter(p => !perms?.has(PermissionFlagsBits[p]))
      return { id: ch.id, guildId: ch.guild.id, name: String((ch as { name?: string }).name ?? ch.id), kind, adapterCreator: ch.guild.voiceAdapterCreator, missingPerms: [...missingPerms] }
    },
    // From guild.voiceStates, NOT channel.members: the latter skips voice states with no cached member
    // (plan §1), which would make an uncached human invisible to the "alone" check.
    presentUserIds(guildId, channelId) {
      const g = client.guilds.cache.get(guildId)
      if (!g) return []
      const out: string[] = []
      for (const vs of g.voiceStates.cache.values()) {
        if (vs.channelId !== channelId) continue
        const b = vs.member?.user.bot
        if (b !== undefined) bots.set(vs.id, b)
        out.push(vs.id)
      }
      return out
    },
    async isBot(id) {
      const c = bots.get(id)
      if (c !== undefined) return c
      const cached = client.users.cache.get(id)
      const u = cached ?? (await client.users.fetch(id))
      bots.set(id, u.bot)
      return u.bot
    },
    isBotCached(id) {
      const c = bots.get(id)
      if (c !== undefined) return c
      const u = client.users.cache.get(id)
      if (u) { bots.set(id, u.bot); return u.bot }
      return undefined
    },
    username: id => client.users.cache.get(id)?.username ?? id,
    postText: (ch, text, mentionIds) => hooks.sendText(ch, text, mentionIds ?? []),
    notify: hooks.notify,
    dmOwner: hooks.dmOwner,
    ownerId: hooks.ownerId,
    dunk: hooks.dunk,
    loadAccess: hooks.loadAccess,
    health: hooks.health,
    assertSendable: hooks.assertSendable,
  }
}
