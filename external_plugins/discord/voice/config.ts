/**
 * Voice configuration from the bot's environment (plan §2.7). Nothing here is read unless DISCORD_VOICE=1.
 *
 * Secrets: the Gemini key is NOT in this object. Only the PATH of a key file is; gemini.ts reads the key
 * from it at the point of use (decision 2).
 */

import { existsSync, mkdirSync, chmodSync, realpathSync, statSync } from 'fs'
import { homedir } from 'os'
import { dirname, isAbsolute, join, resolve } from 'path'
import type { DeliverMode } from './access'

export type VoiceConfig = {
  /** DISCORD_VOICE=1. With it off nothing else in voice/ is imported (server.ts gates the dynamic import). */
  enabled: boolean
  /** Path of a 0600 file holding GEMINI_API_KEY. null = "not configured" (STT/TTS refuse with that message). */
  keyFile: string | null
  qaDir: string
  /**
   * Voice STATE that must survive deleting the QA dir: opt-outs, the rejoin marker, play scratch files.
   * Default ~/.local/state/claude-voice-state/<bot> — a sibling of the QA root, so clearing transcripts never
   * clears who opted out.
   */
  stateDir: string
  qaDays: number
  qaAudioDays: number
  sttModel: string
  /** Asked when sttModel fails; null for none. */
  sttFallbackModel: string | null
  /** The bot's word list, one entry a line, # for a comment (names, games, code: what a transcriber would misspell). Read again when it changes. */
  vocabFile: string
  /** The env named one: its absence is then worth a word. */
  vocabFileSet: boolean
  ttsModel: string
  ttsVoice: string
  /** One short delivery string sent as annotations[0].style; '' for none. */
  /** Gain on everything the bot SAYS (0-2, 1 = as generated); a played file has its own volume. */
  ttsVolume: number
  /** Tempo of everything the bot SAYS (0.5-2, 1 = as generated), pitch unchanged. */
  ttsSpeed: number
  ttsStyle: string
  /** Transcribed minutes per UTC day before listening pauses (decision 7: 120). */
  dailyMinutes: number
  /** What reaches the assistant where a channel's own voice entry does not say (`deliver`). */
  deliver: DeliverMode
  /** Silence that ends an utterance. Longer = fewer sentences cut at a pause, and a slower answer. */
  silenceMs: number
  /** Being talked over stops what the bot says after this much speech from the person it is answering. */
  bargeMs: number
  /** Utterances from one speaker less than this apart are delivered as one message. Never under silenceMs. */
  mergeMs: number
  /** Minutes alone, and minutes without anyone speaking, before the bot leaves on its own. 0 = stay. */
  aloneMinutes: number
  idleMinutes: number
  /** Tell the assistant when someone joins or leaves the voice channel it is in. */
  joinEvents: boolean
  ffmpegPath: string
  /** Roots voice_play may read files from. Each is realpath'd at check time. */
  mediaRoots: string[]
  /** Daily counts-only digest to the owner (decision 10), and for how many days after it first runs. */
  digest: boolean
  digestDays: number
}

const num = (v: string | undefined, d: number, min: number, max: number): number => {
  const n = v === undefined || v.trim() === '' ? NaN : Number(v)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d
}

const safeName = (s: string) => s.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'default'

export type ConfigContext = {
  /** CLAUDE_CONFIG_DIR (or ~/.claude): the bot's own media dir sits beside it, at <bot dir>/media. */
  claudeHome: string
  /** BOT_SESSION_NAME, used for the default QA dir name. */
  botName?: string | null
  home?: string
  uid?: number
}

export function loadVoiceConfig(env: Record<string, string | undefined>, ctx: ConfigContext): VoiceConfig {
  const silenceMs = num(env.DISCORD_VOICE_SILENCE_MS, 1500, 300, 5000)
  const deliver = env.DISCORD_VOICE_DELIVER?.trim().toLowerCase()
  const home = ctx.home ?? homedir()
  const bot = safeName(ctx.botName ?? env.BOT_SESSION_NAME ?? 'default')
  const qaDir = env.DISCORD_VOICE_QA_DIR?.trim() || join(home, '.local', 'state', 'claude-voice', bot)
  const stateDir = env.DISCORD_VOICE_STATE_DIR?.trim() || join(home, '.local', 'state', 'claude-voice-state', bot)
  // Default root: the bot's own media dir only (~/claude-discord/<bot>/media when CLAUDE_CONFIG_DIR is
  // ~/claude-discord/<bot>/.claude). NOT the whole /tmp/claude-<uid> tree, which holds every session's scratch
  // files for this uid; add a narrower dir with DISCORD_VOICE_MEDIA_ROOTS if one is needed.
  const defaultRoots = [join(dirname(ctx.claudeHome), 'media')]
  const extraRoots = (env.DISCORD_VOICE_MEDIA_ROOTS ?? '').split(':').map(s => s.trim()).filter(s => s && isAbsolute(s))
  return {
    enabled: env.DISCORD_VOICE === '1',
    keyFile: env.DISCORD_VOICE_KEY_FILE?.trim() || null,
    qaDir,
    stateDir,
    qaDays: num(env.DISCORD_VOICE_QA_DAYS, 30, 1, 365),
    qaAudioDays: num(env.DISCORD_VOICE_QA_AUDIO_DAYS, 7, 1, 30),
    // Measured 2026-12-18 (parent, VoX's 8 real clips): 3.5 Flash-Lite as fast as 2.5 Flash (0.77 s median)
    // and right on every clip with the name hint; 3.8 Flash-Lite TTS streams first audio at ~0.87 s.
    sttModel: env.DISCORD_VOICE_STT_MODEL?.trim() || 'gemini-3.5-flash-lite',
    sttFallbackModel: env.DISCORD_VOICE_STT_FALLBACK !== undefined ? env.DISCORD_VOICE_STT_FALLBACK.trim() || null : 'gemini-3.5-flash-lite',
    vocabFile: env.DISCORD_VOICE_VOCAB_FILE?.trim().replace(/^~(?=\/)/, home) || join(dirname(ctx.claudeHome), 'voice-vocabulary.txt'),
    vocabFileSet: !!env.DISCORD_VOICE_VOCAB_FILE?.trim(),
    ttsModel: env.DISCORD_VOICE_TTS_MODEL?.trim() || 'gemini-3.8-flash-lite-tts',
    ttsVoice: env.DISCORD_VOICE_TTS_VOICE?.trim() || 'Leda',
    ttsVolume: num(env.DISCORD_VOICE_TTS_VOLUME, 1, 0, 2),
    ttsSpeed: num(env.DISCORD_VOICE_TTS_SPEED, 1, 0.5, 2),
    ttsStyle: env.DISCORD_VOICE_TTS_STYLE !== undefined ? env.DISCORD_VOICE_TTS_STYLE.trim() : 'dry deadpan, a little weary, quick',
    dailyMinutes: num(env.DISCORD_VOICE_DAILY_MINUTES, 120, 0, 24 * 60),
    deliver: deliver === 'all' || deliver === 'off' ? deliver : 'addressed',
    // First real call (2026-12-18): "tinyclaw" … 1.2 s … 1.7 s … "how many milligrams are in a gram" went out as
    // three messages at 0.8 s / 1.2 s.
    silenceMs,
    // 0.4 s until 0.9.7: a "yeah" or a laugh cut every answer off (VoX, 2026-12-18: "only shut up if they continue to
    // speak over you for a long time").
    bargeMs: num(env.DISCORD_VOICE_BARGE_MS, 4000, 400, 60_000),
    mergeMs: Math.max(silenceMs, num(env.DISCORD_VOICE_MERGE_MS, 2500, 300, 10_000)),
    aloneMinutes: num(env.DISCORD_VOICE_ALONE_MINUTES, 2, 0, 24 * 60),
    idleMinutes: num(env.DISCORD_VOICE_IDLE_MINUTES, 30, 0, 24 * 60),
    joinEvents: env.DISCORD_VOICE_JOIN_EVENTS !== '0',
    ffmpegPath: env.DISCORD_VOICE_FFMPEG?.trim() || 'ffmpeg',
    mediaRoots: env.DISCORD_VOICE_MEDIA_ROOTS_ONLY === '1' ? extraRoots : [...defaultRoots, ...extraRoots],
    digest: env.DISCORD_VOICE_DIGEST === '1',
    digestDays: num(env.DISCORD_VOICE_DIGEST_DAYS, 14, 1, 365),
  }
}

/**
 * The nearest ancestor of `p` that exists, realpath'd. A QA dir that does not exist yet is judged by
 * where it WILL be created, which is under this ancestor.
 */
function nearestExistingReal(p: string): string {
  let cur = resolve(p)
  for (;;) {
    if (existsSync(cur)) return realpathSync(cur)
    const up = dirname(cur)
    if (up === cur) return cur
    cur = up
  }
}

/**
 * The git work tree containing `p`, or null. Walks up looking for a `.git` entry (a directory in a normal
 * checkout, a file in a linked worktree or submodule). Symlinks are resolved first, so a symlink from
 * outside into a repo is still caught.
 */
export function gitWorkTreeOf(p: string): string | null {
  let cur = nearestExistingReal(p)
  for (;;) {
    if (existsSync(join(cur, '.git'))) return cur
    const up = dirname(cur)
    if (up === cur) return null
    cur = up
  }
}

/**
 * Create (or tighten) the QA dir: 0700, and REFUSED inside any git work tree (plan §1: the bot's state dir
 * is in a work tree pushed to a backup repo, so a QA log there would be published). Throws with the reason.
 */
export function ensureQaDir(dir: string, what = 'QA', envName = 'DISCORD_VOICE_QA_DIR'): string {
  if (!isAbsolute(dir)) throw new Error(`voice ${what} dir must be absolute, got ${JSON.stringify(dir)}`)
  const repo = gitWorkTreeOf(dir)
  if (repo) throw new Error(`voice ${what} dir ${dir} is inside the git work tree ${repo} — refusing (it would be committed). Set ${envName} outside any repo.`)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  chmodSync(dir, 0o700)
  // Check again on the realpath now that it exists: a symlinked QA dir pointing into a repo is the same leak.
  const real = realpathSync(dir)
  const repo2 = gitWorkTreeOf(real)
  if (repo2) throw new Error(`voice ${what} dir ${dir} resolves to ${real}, inside the git work tree ${repo2} — refusing.`)
  if ((statSync(real).mode & 0o077) !== 0) chmodSync(real, 0o700)
  return real
}
