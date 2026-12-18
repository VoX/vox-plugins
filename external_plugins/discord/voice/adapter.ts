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
import type { PacketDecoder } from './vad'

const RAW = Symbol('raw')

export const MAX_MISSED_FRAMES = 250

/** Resolve true once `target` is in one of `statuses`, false after `ms`. Ignores 'error' events. */
export function waitForStatus(target: { state: { status: string }; on(ev: 'stateChange', cb: (o: unknown, n: { status: string }) => void): unknown; off(ev: 'stateChange', cb: (o: unknown, n: { status: string }) => void): unknown }, statuses: readonly string[], ms: number): Promise<boolean> {
  if (statuses.includes(target.state.status)) return Promise.resolve(true)
  return new Promise(resolve => {
    const onChange = (_o: unknown, n: { status: string }) => { if (statuses.includes(n.status)) finish(true) }
    const timer = setTimeout(() => finish(statuses.includes(target.state.status)), ms)
    const finish = (v: boolean) => { clearTimeout(timer); target.off('stateChange', onChange); resolve(v) }
    target.on('stateChange', onChange)
  })
}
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

/**
 * opusscript: Opus compiled to WASM, so no second native module. Only levels are read from what it decodes; the
 * packets themselves go to the transcriber untouched. If it cannot load, listening still works without the gate.
 */
async function loadDecoderFactory(): Promise<() => PacketDecoder | null> {
  try {
    const { default: OpusScript } = await import('opusscript')
    return () => {
      try {
        const d = new OpusScript(48_000, 1, OpusScript.Application.VOIP)
        return {
          decode: pkt => { const o = d.decode(pkt); return new Int16Array(o.buffer, o.byteOffset, o.length >> 1) },
          close: () => { try { d.delete() } catch {} },
        }
      } catch { return null }
    }
  } catch { return () => null }
}

/** The library's VoiceConnectionDisconnectReason, by number. */
const DISCONNECT_REASONS = ['websocket_close', 'adapter_unavailable', 'endpoint_removed', 'manual']

/** Why a connection left its last state, for the log: "close 4014 (websocket_close)", "endpoint_removed", "close 1006". */
export function dropDetail(st: object, closeCode: number | null): string | undefined {
  const { reason, closeCode: own } = st as { reason?: number; closeCode?: number }
  const code = own ?? closeCode
  const why = typeof reason === 'number' ? DISCONNECT_REASONS[reason] ?? `reason ${reason}` : undefined
  if (code === null || code === undefined) return why
  return `close ${code}${why ? ` (${why})` : ''}`
}

export async function loadVoiceLib(): Promise<VoiceLib> {
  const V = await import('@discordjs/voice')
  const createDecoder = await loadDecoderFactory()
  const wrapConn = (c: DV.VoiceConnection): WithRaw<VConn, DV.VoiceConnection> => ({
    [RAW]: c,
    status: () => c.state.status as ConnStatus,
    onStatus: cb => {
      // The library keeps the voice socket's close code only for 4014; the others show up here alone. prepend: its own
      // 'close' handler is what changes the state, so a listener added after it would report the PREVIOUS code.
      let seen: unknown = null, closeCode: number | null = null
      const watch = (st: unknown) => {
        const n = (st as { networking?: { prependListener?(ev: 'close', f: (code: number) => void): unknown } }).networking
        if (n && n !== seen && n.prependListener) { seen = n; n.prependListener('close', code => { closeCode = code }) }
      }
      watch(c.state)
      c.on('stateChange', (o, nw) => {
        watch(nw)
        if (o.status === nw.status) return
        const detail = dropDetail(nw, closeCode)
        closeCode = null
        cb(nw.status as ConnStatus, o.status as ConnStatus, detail)
      })
    },
    onError: cb => { c.on('error', cb) },
    onSpeakingStart: cb => { c.receiver.speaking.on('start', cb) },
    onSpeakingEnd: cb => { c.receiver.speaking.on('end', cb) },
    subscribe: (userId, silenceMs) => c.receiver.subscribe(userId, { end: { behavior: V.EndBehaviorType.AfterSilence, duration: silenceMs } }),
    receiveReady: () => receiveReady(c),
    channelId: () => c.joinConfig.channelId,
    attachPlayer: p => { c.subscribe((p as WithRaw<VPlayer, DV.AudioPlayer>)[RAW]) },
    destroy: () => { if (c.state.status !== V.VoiceConnectionStatus.Destroyed) c.destroy() },
  })
  return {
    createDecoder,
    join: ({ guildId, channelId, adapterCreator }) => wrapConn(V.joinVoiceChannel({
      guildId, channelId,
      adapterCreator: adapterCreator as DV.DiscordGatewayAdapterCreator,
      // The library's default is DEAF (index.js:2692-2697): no audio is received at all with it.
      selfDeaf: false,
      selfMute: false,
    })),
    createPlayer: () => {
      // maxMissedFrames: the default (5 frames = 100 ms) ends a STREAMED answer at the first network hiccup
      // (measured: 900 ms of 3000 played after one 400 ms stall). 250 frames = 5 s of patience; the session's
      // own watchdog handles a stream that is really dead.
      const p = V.createAudioPlayer({ behaviors: { noSubscriber: V.NoSubscriberBehavior.Pause, maxMissedFrames: MAX_MISSED_FRAMES } })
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
    // Not entersState: it rejects on ANY 'error' event the connection emits (a transient UDP error during the
    // DAVE handshake), which turned a recoverable hiccup into a failed join. This waits on state only.
    waitStatus: (conn, statuses, ms) => waitForStatus((conn as WithRaw<VConn, DV.VoiceConnection>)[RAW], statuses, ms),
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
  /** Users whose messages the bot has been given (server.ts's username cache), newest last. */
  knownUserIds(): string[]
}

const NEEDED = ['ViewChannel', 'Connect', 'Speak', 'SendMessages'] as const

export function makeDiscordSide(client: Client, hooks: ServerHooks): DiscordSide {
  const bots = new Map<string, boolean>()
  const primed = new Map<string, number>()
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
    audioState(guildId, userId) {
      const vs = client.guilds.cache.get(guildId)?.voiceStates.cache.get(userId)
      // `deaf` and `mute` cover both the person's own switch and a moderator's.
      return vs?.deaf ? 'deafened' : vs?.mute ? 'muted' : null
    },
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
    knownPeople(guildId) {
      const g = client.guilds.cache.get(guildId)
      if (!g) return []
      return [...g.members.cache.values()].filter(m => !m.user.bot)
        .map(m => ({ id: m.id, names: [...new Set([m.user.username, m.displayName])] }))
    },
    async primePeople(guildId) {
      const g = client.guilds.cache.get(guildId)
      if (!g || Date.now() - (primed.get(guildId) ?? 0) < 3_600_000) return
      primed.set(guildId, Date.now())
      // By id, 100 at most: that needs no privileged intent, and ids not in this server just do not come back.
      const ids = hooks.knownUserIds().slice(-100)
      if (ids.length) await g.members.fetch({ user: ids })
    },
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
