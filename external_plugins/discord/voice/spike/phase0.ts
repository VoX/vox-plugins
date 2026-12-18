#!/usr/bin/env bun
/**
 * Phase 0 spike (PLAN-voice-channels.md §4): does @discordjs/voice, on THIS plugin's dependency tree, work
 * under Bun (and, for comparison, Node) on this box? Runs the seven Phase 0 steps against a separate TEST
 * application, never the live bot, and writes each step's pass/fail to a results file.
 *
 * Runs under both runtimes from external_plugins/discord/:
 *   bun  voice/spike/phase0.ts --guild <id> --voice <id> --text <id> [--expect-bot-id <id>]
 *   node voice/spike/phase0.ts --guild <id> --voice <id> --text <id> [--expect-bot-id <id>]
 * (Node >= 22.18 strips the types itself; this file and the modules it imports use erasable syntax only.)
 *
 * Token: ONLY from DISCORD_VOICE_TEST_TOKEN. Refused if it equals DISCORD_BOT_TOKEN (the live bot). Never
 * printed. --expect-bot-id (or VOICE_SPIKE_EXPECT_BOT_ID) is REQUIRED: the run aborts unless the logged-in user
 * is that id, so a live bot's token pasted by mistake cannot run the spike.
 * Gemini (optional): DISCORD_VOICE_KEY_FILE = a 0600 file holding GEMINI_API_KEY. With it, step 2 speaks
 * real TTS and step 3 transcribes; without it step 2 plays a tone and step 3 saves the audio only.
 *
 * Options:
 *   --steps 1,2,3,4,5,6,7   which steps (1 always runs: it is the join)
 *   --name <word>           the name people say first in step 3 (default: the bot's username)
 *   --step4-min 3           how long step 4 watches people come and go
 *   --hold-min 10           step 7's hold
 *   --confirm-sec 60        how long to wait for a ✅/❌ reaction on the human-checked steps
 *   --out <dir>             results dir (default ~/.local/state/claude-voice/spike/<stamp>-<runtime>/; refused
 *                           inside a git work tree — the results hold transcripts of people)
 *   --audio-dir <dir>       where utterance .ogg files go (default ~/.local/state/claude-voice/spike/<stamp>/;
 *                           refused inside a git work tree)
 *   --ffmpeg <path>         default $DISCORD_VOICE_FFMPEG or `ffmpeg` on PATH (ffprobe beside it, or on PATH)
 *
 * Consent: nothing is subscribed until a notice is posted in --text saying the call is recorded and
 * transcribed for this test. If that post fails the spike stops.
 */

import { Client, GatewayIntentBits, ChannelType, type Message, type TextBasedChannel } from 'discord.js'
import * as V from '@discordjs/voice'
import { appendFileSync, mkdirSync, writeFileSync, readFileSync } from 'fs'
import { homedir } from 'os'
import { join, resolve } from 'path'
import { spawnSync } from 'child_process'
import { performance } from 'perf_hooks'
import { OggOpusWriter } from '../ogg.ts'
import { matchName } from '../names.ts'
import { transcribe, synthesize, synthesizeStream, type FetchLike } from '../gemini.ts'
import { transcode, ttsArgs } from '../ffmpeg.ts'
import { gitWorkTreeOf } from '../config.ts'

// ── args ─────────────────────────────────────────────────────────────────────────────────────────────
const argv = process.argv.slice(2)
function arg(name: string, envName?: string): string | undefined {
  const i = argv.indexOf(`--${name}`)
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1]
  return envName ? process.env[envName] : undefined
}
const RUNTIME = typeof (globalThis as any).Bun !== 'undefined' ? `bun-${(globalThis as any).Bun.version}` : `node-${process.versions.node}`
const STAMP = new Date().toISOString().replace(/[:.]/g, '-')
const GUILD = arg('guild', 'VOICE_SPIKE_GUILD')
const VOICE_CH = arg('voice', 'VOICE_SPIKE_VOICE')
const TEXT_CH = arg('text', 'VOICE_SPIKE_TEXT')
const EXPECT_BOT = arg('expect-bot-id', 'VOICE_SPIKE_EXPECT_BOT_ID')
const STEPS = new Set((arg('steps') ?? '1,2,3,4,5,6,7').split(',').map(s => Number(s.trim())).filter(n => n >= 1 && n <= 7))
STEPS.add(1)
const STEP4_MIN = Number(arg('step4-min') ?? 3)
const HOLD_MIN = Number(arg('hold-min') ?? 10)
const CONFIRM_SEC = Number(arg('confirm-sec') ?? 60)
const OUT = resolve(arg('out') ?? join(homedir(), '.local', 'state', 'claude-voice', 'spike', `${STAMP}-${RUNTIME}`))
const AUDIO_DIR = resolve(arg('audio-dir') ?? join(homedir(), '.local', 'state', 'claude-voice', 'spike', `${STAMP}-${RUNTIME}`))
const FFMPEG = arg('ffmpeg') ?? process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg'
const FFPROBE = FFMPEG.endsWith('ffmpeg') && FFMPEG.includes('/') ? FFMPEG.replace(/ffmpeg$/, 'ffprobe') : 'ffprobe'
const KEY_FILE = process.env.DISCORD_VOICE_KEY_FILE?.trim() || null
const snow = /^\d{17,20}$/

function die(msg: string): never { process.stderr.write(`phase0: ${msg}\n`); process.exit(2) }
if (!GUILD || !snow.test(GUILD) || !VOICE_CH || !snow.test(VOICE_CH) || !TEXT_CH || !snow.test(TEXT_CH)) {
  die('need --guild, --voice and --text (snowflake ids), or VOICE_SPIKE_GUILD / VOICE_SPIKE_VOICE / VOICE_SPIKE_TEXT')
}
const TOKEN = process.env.DISCORD_VOICE_TEST_TOKEN
if (!TOKEN) die('DISCORD_VOICE_TEST_TOKEN is not set (the TEST application\'s token; the live bot token is never used)')
if (process.env.DISCORD_BOT_TOKEN && process.env.DISCORD_BOT_TOKEN === TOKEN) die('DISCORD_VOICE_TEST_TOKEN is the live bot\'s token — refusing')
if (gitWorkTreeOf(AUDIO_DIR)) die(`--audio-dir ${AUDIO_DIR} is inside a git work tree; recordings must not live in a repo`)
if (gitWorkTreeOf(OUT)) die(`--out ${OUT} is inside a git work tree; the results hold transcripts and must not live in a repo`)
if (!EXPECT_BOT || !snow.test(EXPECT_BOT)) die('--expect-bot-id <test app bot user id> is required (or VOICE_SPIKE_EXPECT_BOT_ID)')
mkdirSync(OUT, { recursive: true, mode: 0o700 })
mkdirSync(AUDIO_DIR, { recursive: true, mode: 0o700 })

// ── results ──────────────────────────────────────────────────────────────────────────────────────────
const RESULTS = join(OUT, 'results.jsonl')
const SUMMARY = join(OUT, 'summary.txt')
type StepResult = { step: number; name: string; pass: boolean | null; details: Record<string, unknown> }
const results: StepResult[] = []
function log(kind: string, data: Record<string, unknown> = {}): void {
  const rec = { t: new Date().toISOString(), kind, ...data }
  appendFileSync(RESULTS, JSON.stringify(rec) + '\n', { mode: 0o600 })
  process.stdout.write(`${kind} ${JSON.stringify(data)}\n`)
}
function record(r: StepResult): void {
  results.push(r)
  log('step', r as unknown as Record<string, unknown>)
}
function writeSummary(): void {
  const label = (p: boolean | null) => (p === true ? 'PASS' : p === false ? 'FAIL' : 'UNCONFIRMED')
  const lines = [
    `Phase 0 spike — ${RUNTIME} — ${new Date().toISOString()}`,
    `guild ${GUILD} voice ${VOICE_CH} text ${TEXT_CH}; gemini ${KEY_FILE ? 'configured' : 'not configured (tone + saved audio only)'}`,
    `results: ${RESULTS}`,
    `audio:   ${AUDIO_DIR}`,
    '',
    ...results.map(r => `step ${r.step} ${label(r.pass).padEnd(11)} ${r.name} — ${JSON.stringify(r.details)}`),
    '',
    'Plan §4 exit: all pass under Bun → in-process; Bun fails but Node passes → sidecar; both fail → library problem.',
  ]
  writeFileSync(SUMMARY, lines.join('\n') + '\n', { mode: 0o600 })
}

let uncaught = 0
process.on('uncaughtException', e => { uncaught++; log('uncaught_exception', { error: String(e?.stack ?? e).slice(0, 800) }) })
process.on('unhandledRejection', e => { uncaught++; log('unhandled_rejection', { error: String((e as Error)?.stack ?? e).slice(0, 800) }) })

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const pct = (xs: number[], p: number) => {
  if (xs.length === 0) return null
  const s = [...xs].sort((a, b) => a - b)
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10) / 10
}

// ── discord ──────────────────────────────────────────────────────────────────────────────────────────
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.GuildMessageReactions],
})
let textCh: (TextBasedChannel & { send: (o: any) => Promise<Message> }) | null = null

async function post(content: string): Promise<Message | null> {
  if (!textCh) return null
  try { return await textCh.send({ content, allowedMentions: { parse: [] } }) } catch (e) { log('post_failed', { error: String((e as Error).message) }); return null }
}

/** ✅/❌ from a human on `msg` within CONFIRM_SEC. null = nobody answered. */
async function confirm(msg: Message | null): Promise<boolean | null> {
  if (!msg) return null
  await msg.react('✅').catch(() => {})
  await msg.react('❌').catch(() => {})
  try {
    const got = await msg.awaitReactions({
      filter: (r, u) => !u.bot && (r.emoji.name === '✅' || r.emoji.name === '❌'),
      max: 1,
      time: CONFIRM_SEC * 1000,
    })
    const r = got.first()
    return r ? r.emoji.name === '✅' : null
  } catch { return null }
}

// ── voice state ──────────────────────────────────────────────────────────────────────────────────────
type Utt = {
  n: number; userId: string; speakingAt: number; subscribedAt: number; firstPacketAt: number | null
  received: number; seenAtStart: number; seenAtClose: number | null; preReadyDropped: number; error: string | null; closedAt: number | null
  writer: OggOpusWriter; file: string | null; bytes: number; decodeOk: boolean | null; transcript: string | null
}
let conn: any = null
// Same missed-frame allowance as the plugin's player (adapter.ts): a streamed answer survives a network hiccup.
const player = V.createAudioPlayer({ behaviors: { noSubscriber: V.NoSubscriberBehavior.Pause, maxMissedFrames: 250 } })
player.on('error', e => log('player_error', { error: e.message }))
const bots = new Map<string, boolean>()
const utterances: Utt[] = []
const open = new Map<string, Utt>()
const seen = new Map<string, number>()  // packets the speaking map saw per user (all of them, before any filtering)
const daveLines: Array<{ t: number; line: string }> = []
const streamErrors: Array<{ t: number; userId: string; error: string }> = []
const sendStamps: number[] = []
let recordSends = false
let listening = false
let uttSeq = 0

function daveState(c: any): { status: string; net: number | null; protocol: number | null; sessionReady: boolean | null; receiveReady: boolean } {
  const status = c?.state?.status ?? 'none'
  const ns = c?.state?.networking?.state
  const net = typeof ns?.code === 'number' ? ns.code : null
  const dave = ns?.dave
  const protocol = typeof dave?.protocolVersion === 'number' ? dave.protocolVersion : null
  const sessionReady = dave ? dave.session?.ready === true : null
  // The receive path DAVE-decrypts only when the connection AND networking are ready; before that, and
  // while the DAVE session is not ready, packets pass through still end-to-end encrypted. Drop those.
  const receiveReady = status === 'ready' && (net === 4 || net === 5) && (!dave || protocol === 0 || sessionReady === true)
  return { status, net, protocol, sessionReady, receiveReady }
}

async function isBot(userId: string): Promise<boolean> {
  const c = bots.get(userId)
  if (c !== undefined) return c
  try { const u = await client.users.fetch(userId); bots.set(userId, u.bot); return u.bot } catch { return false }
}

function closeUtt(u: Utt): void {
  if (u.closedAt !== null) return
  u.closedAt = performance.now()
  u.seenAtClose = seen.get(u.userId) ?? 0
  open.delete(u.userId)
  const ogg = u.writer.end()
  u.bytes = ogg.length
  if (u.received > 0) {
    u.file = join(AUDIO_DIR, `utt-${String(u.n).padStart(4, '0')}-${u.userId}.ogg`)
    writeFileSync(u.file, ogg, { mode: 0o600 })
    // Garbage (still-encrypted) payloads fail to decode: this is how a pre-ready leak would show.
    const dec = spawnSync(FFMPEG, ['-v', 'error', '-i', u.file, '-f', 'null', '-'], { encoding: 'utf8' })
    u.decodeOk = dec.status === 0 && dec.stderr.trim() === ''
  }
  log('utterance', {
    n: u.n, user_id: u.userId, ms: Math.round(u.closedAt - u.speakingAt), received: u.received,
    seen_from_start: u.seenAtClose - u.seenAtStart, pre_ready_dropped: u.preReadyDropped,
    first_packet_ms: u.firstPacketAt === null ? null : Math.round((u.firstPacketAt - u.subscribedAt) * 10) / 10,
    decode_ok: u.decodeOk, error: u.error, file: u.file,
  })
}

function attach(c: any): void {
  c.on('error', (e: Error) => log('connection_error', { error: e.message }))
  c.on('stateChange', (o: any, n: any) => log('connection_state', { from: o.status, to: n.status }))
  // DAVE lines only. The library's other debug output includes raw voice-gateway payloads (session ids,
  // the voice token), which must not land in a results file.
  c.on('debug', (m: string) => {
    if (/>>|<<|token/i.test(m)) return
    if (/transition|epoch|MLS|decrypt|downgrad|upgrad|Session (initialized|reinitialized|reset)|external sender/i.test(m)) {
      daveLines.push({ t: performance.now(), line: m.slice(0, 200) })
      log('dave', { line: m.slice(0, 200) })
    }
  })
  const recv = c.receiver
  // Count every packet the speaking map sees, before the subscription lookup, to detect clipping.
  const sp = recv.speaking
  const origOnPacket = sp.onPacket.bind(sp)
  sp.onPacket = (uid: string) => { seen.set(uid, (seen.get(uid) ?? 0) + 1); origOnPacket(uid) }
  // SYNCHRONOUS subscribe in the 'start' handler: the library emits 'start' and then, for the very same
  // packet, looks up the subscription. Any await before subscribe() loses the first word.
  sp.on('start', (userId: string) => {
    if (!listening || userId === client.user?.id || bots.get(userId) === true || open.has(userId)) return
    const stream = recv.subscribe(userId, { end: { behavior: V.EndBehaviorType.AfterSilence, duration: 800 } })
    const u: Utt = {
      n: ++uttSeq, userId, speakingAt: performance.now(), subscribedAt: performance.now(), firstPacketAt: null,
      received: 0, seenAtStart: (seen.get(userId) ?? 1) - 1, seenAtClose: null, preReadyDropped: 0, error: null, closedAt: null,
      writer: new OggOpusWriter(), file: null, bytes: 0, decodeOk: null, transcript: null,
    }
    open.set(userId, u)
    utterances.push(u)
    if (!bots.has(userId)) void isBot(userId).then(b => { if (b) { try { stream.destroy() } catch {} } })
    stream.on('data', (pkt: Buffer) => {
      if (u.firstPacketAt === null) u.firstPacketAt = performance.now()
      if (!daveState(c).receiveReady) { u.preReadyDropped++; return }
      if (u.writer.packetCount >= 3000) { try { stream.destroy() } catch {} ; return } // 60 s cap
      u.writer.push(pkt)
      u.received++
    })
    stream.on('error', (e: Error) => { u.error = e.message; streamErrors.push({ t: performance.now(), userId, error: e.message }) })
    stream.once('end', () => closeUtt(u))
    stream.once('close', () => closeUtt(u))
  })
  // Packet send timing for step 6: stamp every dispatched packet.
  const origDispatch = c.dispatchAudio.bind(c)
  c.dispatchAudio = () => { const r = origDispatch(); if (r && recordSends) sendStamps.push(performance.now()); return r }
  c.subscribe(player)
}

async function joinVoice(): Promise<{ ok: boolean; msReady: number | null; msDave: number | null; state: ReturnType<typeof daveState>; error?: string }> {
  const guild = await client.guilds.fetch(GUILD!)
  const t0 = performance.now()
  conn = V.joinVoiceChannel({
    channelId: VOICE_CH!, guildId: GUILD!, adapterCreator: guild.voiceAdapterCreator as any,
    selfDeaf: false, selfMute: false, debug: true,
  })
  attach(conn)
  try {
    await V.entersState(conn, V.VoiceConnectionStatus.Ready, 30_000)
  } catch (e) {
    return { ok: false, msReady: null, msDave: null, state: daveState(conn), error: `not Ready in 30 s: ${(e as Error).message}` }
  }
  const msReady = Math.round(performance.now() - t0)
  const deadline = performance.now() + 30_000
  while (!daveState(conn).receiveReady && performance.now() < deadline) await sleep(100)
  const st = daveState(conn)
  return { ok: st.receiveReady, msReady, msDave: st.receiveReady ? Math.round(performance.now() - t0) : null, state: st }
}

function leaveVoice(): void {
  try { conn?.destroy() } catch {}
  conn = null
  for (const u of [...open.values()]) closeUtt(u)
}

async function playOgg(stream: NodeJS.ReadableStream, maxMs: number): Promise<{ played: boolean; ms: number }> {
  const res = V.createAudioResource(stream as any, { inputType: V.StreamType.OggOpus })
  player.play(res)
  try {
    await V.entersState(player, V.AudioPlayerStatus.Playing, 10_000)
    await V.entersState(player, V.AudioPlayerStatus.Idle, maxMs)
    return { played: true, ms: res.playbackDuration }
  } catch (e) {
    log('play_error', { error: (e as Error).message })
    player.stop(true)
    return { played: false, ms: res.playbackDuration }
  }
}

function tonePcm(seconds: number, rate = 24000, hz = 440): Buffer {
  const b = Buffer.alloc(seconds * rate * 2)
  for (let i = 0; i < seconds * rate; i++) b.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / rate) * 0.25 * 32767), i * 2)
  return b
}

async function speak(text: string): Promise<{ pcm: Buffer; rate: number; source: 'tts' | 'tone'; error?: string }> {
  if (KEY_FILE) {
    try {
      const r = await synthesize({ fetch: fetch as unknown as FetchLike, keyFile: KEY_FILE, model: process.env.DISCORD_VOICE_TTS_MODEL ?? 'gemini-3.8-flash-lite-tts', voice: process.env.DISCORD_VOICE_TTS_VOICE ?? 'Leda', text, style: process.env.DISCORD_VOICE_TTS_STYLE ?? 'dry deadpan, a little weary, quick' })
      return { pcm: r.pcm, rate: r.rate, source: 'tts' }
    } catch (e) {
      return { pcm: tonePcm(3), rate: 24000, source: 'tone', error: (e as Error).message }
    }
  }
  return { pcm: tonePcm(3), rate: 24000, source: 'tone' }
}

function humansInVoice(): string[] {
  const g = client.guilds.cache.get(GUILD!)
  if (!g) return []
  return [...g.voiceStates.cache.values()].filter(vs => vs.channelId === VOICE_CH && vs.id !== client.user?.id && bots.get(vs.id) !== true).map(vs => vs.id)
}

// ── steps ────────────────────────────────────────────────────────────────────────────────────────────
async function step1(): Promise<boolean> {
  const r = await joinVoice()
  record({ step: 1, name: 'join selfDeaf:false; DAVE session reaches ready', pass: r.ok, details: {
    ms_to_ready: r.msReady, ms_to_receive_ready: r.msDave, status: r.state.status, networking: r.state.net,
    dave_protocol: r.state.protocol, dave_session_ready: r.state.sessionReady, error: r.error ?? null,
    present: humansInVoice().length,
  } })
  return r.ok
}

async function step2(): Promise<void> {
  const line = '<sigh> testclaw, phase zero, step two. If you can hear me, react with a check mark in the text channel.'
  // With a key: the plugin's REAL path — streamed TTS piped into ffmpeg as it arrives, through the player with
  // the plugin's missed-frame allowance — and the time to first audio. Without one: a tone.
  if (KEY_FILE) {
    const msg = await post('step 2: playing STREAMED TTS now — react ✅ if you heard it whole, ❌ if not or if it cut off')
    const t0 = performance.now()
    let streamErr: string | null = null, firstAudioMs: number | null = null
    let p = { played: false, ms: 0 }
    try {
      const st = await synthesizeStream({ fetch: fetch as unknown as FetchLike, keyFile: KEY_FILE, model: process.env.DISCORD_VOICE_TTS_MODEL ?? 'gemini-3.8-flash-lite-tts', voice: process.env.DISCORD_VOICE_TTS_VOICE ?? 'Leda', text: line, style: process.env.DISCORD_VOICE_TTS_STYLE ?? 'dry deadpan, a little weary, quick' })
      st.done.catch(e => { streamErr = (e as Error).message })
      const tc = transcode(FFMPEG, ttsArgs(st.rate), st.pcm)
      const playing = playOgg(tc.stdout, 60_000)
      const startWait = performance.now() + 15_000
      while (player.state.status !== V.AudioPlayerStatus.Playing && performance.now() < startWait) await sleep(20)
      if (player.state.status === V.AudioPlayerStatus.Playing) firstAudioMs = Math.round(performance.now() - t0)
      p = await playing
      tc.kill()
    } catch (e) { streamErr = (e as Error).message }
    const heard = await confirm(msg)
    record({ step: 2, name: 'play streamed TTS; listeners hear it whole', pass: p.played && p.ms > 500 && !streamErr ? heard : false, details: {
      source: 'tts-stream', first_audio_ms: firstAudioMs, played: p.played, playback_ms: p.ms, stream_error: streamErr, human_heard: heard,
    } })
    return
  }
  const s = await speak(line)
  const msg = await post(`step 2: playing ${s.source === 'tts' ? 'TTS' : 'a 3 s tone (no Gemini key)'} now — react ✅ if you heard it, ❌ if not`)
  const tc = transcode(FFMPEG, ttsArgs(s.rate), s.pcm)
  const p = await playOgg(tc.stdout, 60_000)
  const heard = await confirm(msg)
  record({ step: 2, name: 'play TTS; listeners hear it', pass: p.played && p.ms > 500 ? heard : false, details: {
    source: s.source, tts_error: s.error ?? null, played: p.played, playback_ms: p.ms, human_heard: heard,
  } })
}

async function waitForUtterance(sinceIdx: number, ms: number, minPackets = 25): Promise<Utt | null> {
  const end = performance.now() + ms
  while (performance.now() < end) {
    const u = utterances.slice(sinceIdx).find(x => x.closedAt !== null && x.received >= minPackets)
    if (u) return u
    await sleep(200)
  }
  return null
}

async function step3(name: string): Promise<void> {
  const before = utterances.length
  await post(`step 3: ONE person, say: "${name}, what time is it?" — my name first, then pause.`)
  const u = await waitForUtterance(before, 90_000)
  if (!u) {
    record({ step: 3, name: 'receive + transcribe one person, first word included', pass: false, details: { error: 'no utterance of ≥ 0.5 s in 90 s' } })
    return
  }
  let transcript: string | null = null, sttMs: number | null = null, sttError: string | null = null
  if (KEY_FILE && u.file) {
    try {
      const r = await transcribe({ fetch: fetch as unknown as FetchLike, keyFile: KEY_FILE, model: process.env.DISCORD_VOICE_STT_MODEL ?? 'gemini-3.5-flash-lite', audio: readFileSync(u.file), botNames: [name] })
      transcript = r.text; sttMs = r.ms
    } catch (e) { sttError = (e as Error).message }
  }
  u.transcript = transcript
  const m = transcript !== null ? matchName(transcript, [name]) : null
  const firstWord = m ? m.verdict === 'addressed' && m.at <= 1 : null
  const probe = u.file ? spawnSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', u.file], { encoding: 'utf8' }) : null
  const msg = transcript !== null
    ? await post(`step 3: heard "${transcript.slice(0, 300)}" — react ✅ if that is what was said (first word included), ❌ if not`)
    : await post(`step 3: captured ${u.received} packets (${Math.round(u.received * 20)} ms); no Gemini key, so no transcript — the audio is saved for review. React ✅ to continue.`)
  const human = await confirm(msg)
  // Packets the speaking map saw for this utterance that never reached the subscription. Non-zero at the
  // START is the clipped-first-word failure; the count can also include non-Opus RTP the library filters.
  const missing = Math.max(0, ((u.seenAtClose ?? 0) - u.seenAtStart) - u.received - u.preReadyDropped)
  const automatic = u.decodeOk === true && firstWord !== false
  record({ step: 3, name: 'receive + transcribe one person, first word included', pass: automatic ? human : false, details: {
    user_id: u.userId, received: u.received, pre_ready_dropped: u.preReadyDropped,
    first_packet_ms: u.firstPacketAt === null ? null : Math.round((u.firstPacketAt - u.subscribedAt) * 10) / 10,
    packets_seen_but_not_received: missing, decode_ok: u.decodeOk,
    ffprobe_duration_s: probe && probe.status === 0 ? Number(probe.stdout.trim()) : null,
    transcript, stt_ms: sttMs, stt_error: sttError,
    name_match: m ? { score: m.score, at: m.at, window: m.window, verdict: m.verdict } : null,
    first_word_is_name: firstWord, human_confirmed: human, file: u.file,
  } })
}

async function step4(): Promise<void> {
  const before = utterances.length
  const errBefore = streamErrors.length, daveBefore = daveLines.length, uncaughtBefore = uncaught
  const joins: string[] = [], leaves: string[] = []
  const onVs = (o: any, n: any) => {
    if (n.channelId === VOICE_CH && o.channelId !== VOICE_CH && n.id !== client.user?.id) joins.push(n.id)
    if (o.channelId === VOICE_CH && n.channelId !== VOICE_CH && n.id !== client.user?.id) leaves.push(n.id)
  }
  client.on('voiceStateUpdate', onVs)
  await post(`step 4 (${STEP4_MIN} min): a second and a third person join, talk over each other, leave and rejoin while someone keeps talking.`)
  const end = performance.now() + STEP4_MIN * 60_000
  let stuck = 0
  while (performance.now() < end) {
    await sleep(2000)
    for (const u of open.values()) if (performance.now() - u.speakingAt > 65_000) { stuck++; log('stuck_stream', { user_id: u.userId, n: u.n }) }
  }
  client.off('voiceStateUpdate', onVs)
  await sleep(2000)
  const mine = utterances.slice(before).filter(u => u.closedAt !== null && u.received > 0)
  const speakers = new Set(mine.map(u => u.userId))
  const decodeFails = mine.filter(u => u.decodeOk === false).length
  const pass = joins.length + leaves.length >= 2 && speakers.size >= 2 && stuck === 0 && decodeFails === 0 && uncaught === uncaughtBefore
  record({ step: 4, name: '2nd/3rd person join + leave mid-stream: nothing stuck, pre-ready dropped, errors caught', pass, details: {
    joins: joins.length, leaves: leaves.length, speakers: speakers.size, utterances: mine.length,
    decode_failures: decodeFails, pre_ready_dropped: mine.reduce((a, u) => a + u.preReadyDropped, 0),
    stream_errors: streamErrors.length - errBefore, dave_events: daveLines.length - daveBefore,
    stuck_streams: stuck, uncaught: uncaught - uncaughtBefore,
  } })
}

async function step5(): Promise<void> {
  await post('step 5: someone start talking NOW and keep talking for ~20 s without pausing. I leave in 8 s and rejoin while you talk.')
  await sleep(8000)
  const talking = humansInVoice()
  leaveVoice()
  await sleep(2000)
  const before = utterances.length
  const r = await joinVoice()
  const tReady = performance.now()
  const end = tReady + 30_000
  let first: Utt | null = null
  while (performance.now() < end) {
    first = utterances.slice(before).find(u => u.received > 0) ?? null
    if (first) break
    await sleep(100)
  }
  record({ step: 5, name: 'someone already talking when the bot joins: picked up, and how soon', pass: r.ok && first !== null, details: {
    rejoin_ok: r.ok, ms_to_receive_ready: r.msDave, present_before_leave: talking.length,
    picked_up: first !== null, ms_from_ready_to_first_packet: first?.firstPacketAt ? Math.round(first.firstPacketAt - tReady) : null,
    user_id: first?.userId ?? null,
  } })
}

async function step6(): Promise<void> {
  const file50k = join(OUT, 'load-50k.bin')
  writeFileSync(file50k, Buffer.alloc(50 * 1024, 1))
  const gaps = (stamps: number[]) => stamps.slice(1).map((t, i) => t - stamps[i]!)
  // Baseline: 15 s of tone with no extra load.
  sendStamps.length = 0; recordSends = true
  await playOgg(transcode(FFMPEG, ttsArgs(24000), tonePcm(15)).stdout, 30_000)
  recordSends = false
  const base = gaps(sendStamps)
  // Loaded: the same, while a loop does a synchronous 50 KB readFileSync every 200 ms (plan §4 step 6).
  sendStamps.length = 0; recordSends = true
  let reads = 0
  const loop = setInterval(() => { readFileSync(file50k); reads++ }, 200)
  await playOgg(transcode(FFMPEG, ttsArgs(24000), tonePcm(15)).stdout, 30_000)
  clearInterval(loop)
  recordSends = false
  const loaded = gaps(sendStamps)
  const p99 = pct(loaded, 99)
  record({ step: 6, name: 'packet send gaps < 40 ms p99 under a sync 50 KB read every 200 ms', pass: p99 !== null && loaded.length > 500 && p99 < 40, details: {
    baseline: { packets: base.length + 1, p50: pct(base, 50), p99: pct(base, 99), max: base.length ? Math.round(Math.max(...base)) : null },
    loaded: { packets: loaded.length + 1, p50: pct(loaded, 50), p99, max: loaded.length ? Math.round(Math.max(...loaded)) : null, reads },
  } })
}

async function step7(): Promise<void> {
  await post(`step 7: holding for ${HOLD_MIN} min, then leaving and rejoining. Stay or go as you like.`)
  const end = performance.now() + HOLD_MIN * 60_000
  let samples = 0, notReady = 0
  while (performance.now() < end) {
    await sleep(5000)
    samples++
    if (daveState(conn).status !== 'ready') notReady++
  }
  leaveVoice()
  await sleep(3000)
  const r = await joinVoice()
  record({ step: 7, name: `hold ${HOLD_MIN} min, leave, rejoin`, pass: notReady <= Math.ceil(samples * 0.05) && r.ok, details: {
    samples, not_ready_samples: notReady, rejoin_ok: r.ok, rejoin_ms_to_receive_ready: r.msDave,
  } })
}

// ── run ──────────────────────────────────────────────────────────────────────────────────────────────
let finished = false
async function finish(code: number): Promise<never> {
  if (!finished) {
    finished = true
    listening = false
    leaveVoice()
    writeSummary()
    const short = results.map(r => `${r.step}:${r.pass === true ? '✅' : r.pass === false ? '❌' : '❔'}`).join(' ')
    if (textCh) await post(`phase 0 (${RUNTIME}) done: ${short}. details are in the results file on the box.`)
    log('done', { summary: SUMMARY, steps: short })
  }
  await client.destroy()
  process.exit(code)
}
process.on('SIGINT', () => { log('interrupted'); void finish(130) })
process.on('SIGTERM', () => { log('terminated'); void finish(143) })

client.once('ready', async c => {
  try {
    if (EXPECT_BOT && c.user.id !== EXPECT_BOT) { log('wrong_bot', { logged_in_as: c.user.id, expected: EXPECT_BOT }); return void finish(2) }
    log('start', { runtime: RUNTIME, bot: c.user.tag, bot_id: c.user.id, steps: [...STEPS], out: OUT, audio_dir: AUDIO_DIR, gemini: KEY_FILE ? 'configured' : 'none' })
    log('dependency_report', { report: V.generateDependencyReport().split('\n') })
    const ch = await client.channels.fetch(TEXT_CH!)
    if (!ch || !ch.isTextBased() || ch.type === ChannelType.DM) { log('bad_text_channel'); return void finish(2) }
    textCh = ch as any
    const vch = await client.channels.fetch(VOICE_CH!)
    if (!vch || vch.type !== ChannelType.GuildVoice) { log('bad_voice_channel', { type: vch?.type ?? null }); return void finish(2) }
    // The notice BEFORE anything is captured. No notice, no listening.
    const notice = await post(`🎙️ ${c.user.username} Phase 0 voice test: while I am in <#${VOICE_CH}>, audio is recorded and transcribed (by Google) for this test only, and kept on the test box. Leave the voice channel if you do not want to be recorded.`)
    if (!notice) { log('notice_failed'); return void finish(2) }
    listening = true
    const name = arg('name') ?? c.user.username
    if (!(await step1())) return void finish(1)
    if (STEPS.has(2)) await step2()
    if (STEPS.has(3)) await step3(name)
    if (STEPS.has(4)) await step4()
    if (STEPS.has(5)) await step5()
    if (STEPS.has(6)) await step6()
    if (STEPS.has(7)) await step7()
    await finish(results.every(r => r.pass === true) ? 0 : 1)
  } catch (e) {
    log('fatal', { error: String((e as Error)?.stack ?? e).slice(0, 1200) })
    await finish(1)
  }
})

client.login(TOKEN).catch(e => { log('login_failed', { error: String((e as Error).message) }); process.exit(2) })
