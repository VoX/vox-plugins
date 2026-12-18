/**
 * Gemini speech-to-text and text-to-speech (plan §2.3, §2.5).
 *
 * THE KEY (decision 2): read from its file on EVERY call, sent ONLY as the `x-goog-api-key` header, never
 * put in a URL, never logged, never in an error. The file must be 0600 (no group/other bits). Errors
 * are built from the status and a bounded slice of the response body, and the key is scrubbed from that
 * slice anyway, because an upstream that echoes a request header back would otherwise hand it to the log.
 *
 * `fetch` is injected so the tests never reach Google.
 */

import { readFileSync, statSync } from 'fs'

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
}>

const API_BASE = 'https://generativelanguage.googleapis.com/v1beta/models'

export class VoiceKeyError extends Error {}

/**
 * Read GEMINI_API_KEY from a single-key file. Accepts `GEMINI_API_KEY=...` (optionally quoted or
 * `export`ed) or a file whose only non-comment line is the bare key. Throws without ever including the value.
 */
export function readGeminiKey(keyFile: string | null): string {
  if (!keyFile) throw new VoiceKeyError('voice is not configured: DISCORD_VOICE_KEY_FILE is unset')
  let st
  try { st = statSync(keyFile) } catch { throw new VoiceKeyError(`voice key file ${keyFile} is missing or unreadable`) }
  if ((st.mode & 0o077) !== 0) {
    throw new VoiceKeyError(`voice key file ${keyFile} is readable by group/other (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`)
  }
  const lines = readFileSync(keyFile, 'utf8').split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'))
  for (const l of lines) {
    const m = /^(?:export\s+)?GEMINI_API_KEY\s*=\s*(.*)$/.exec(l)
    if (m) {
      const v = m[1]!.trim().replace(/^(['"])(.*)\1$/, '$2')
      if (v) return v
    }
  }
  if (lines.length === 1 && !lines[0]!.includes('=')) return lines[0]!
  throw new VoiceKeyError(`voice key file ${keyFile} has no GEMINI_API_KEY line`)
}

/** Replace every occurrence of the key (and any `key=` query value) in text bound for a log or error. */
export function scrubKey(text: string, key: string | null): string {
  let out = text
  if (key && key.length >= 4) out = out.split(key).join('[redacted]')
  return out.replace(/([?&]key=)[^&\s"']+/gi, '$1[redacted]')
}

export function modelUrl(model: string): string {
  if (!/^[A-Za-z0-9._-]+$/.test(model)) throw new Error(`invalid model id ${JSON.stringify(model)}`)
  return `${API_BASE}/${model}:generateContent`
}

async function callGemini(opts: {
  fetch: FetchLike
  keyFile: string | null
  model: string
  body: unknown
  timeoutMs: number
}): Promise<any> {
  const key = readGeminiKey(opts.keyFile)
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs)
  try {
    let res
    try {
      res = await opts.fetch(modelUrl(opts.model), {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
        body: JSON.stringify(opts.body),
        signal: ac.signal,
      })
    } catch (e) {
      const aborted = ac.signal.aborted
      throw new Error(aborted ? `gemini ${opts.model}: timed out after ${opts.timeoutMs} ms` : scrubKey(`gemini ${opts.model}: ${(e as Error)?.message ?? e}`, key))
    }
    const text = await res.text()
    if (!res.ok) throw new Error(scrubKey(`gemini ${opts.model}: HTTP ${res.status}: ${text.slice(0, 300)}`, key))
    try { return JSON.parse(text) } catch { throw new Error(`gemini ${opts.model}: response was not JSON`) }
  } finally {
    clearTimeout(timer)
  }
}

export function sttPrompt(botNames: readonly string[]): string {
  const name = botNames[0] ?? 'the bot'
  const alts = botNames.slice(1, 4).map(n => `"${n}"`).join(', ')
  return [
    'Transcribe this audio exactly as spoken, in the language spoken.',
    `The speaker may be talking to a voice assistant named "${name}"${alts ? ` (also written ${alts})` : ''}; when that name is said, spell it exactly that way.`,
    'Return only the transcription, with no labels, quotes or commentary.',
    'If there is no intelligible speech, return an empty response.',
  ].join(' ')
}

export async function transcribe(opts: {
  fetch: FetchLike
  keyFile: string | null
  model: string
  audio: Buffer
  botNames: readonly string[]
  timeoutMs?: number
}): Promise<{ text: string; ms: number }> {
  const t0 = Date.now()
  const json = await callGemini({
    fetch: opts.fetch,
    keyFile: opts.keyFile,
    model: opts.model,
    timeoutMs: opts.timeoutMs ?? 10_000,
    body: {
      contents: [{ parts: [
        { text: sttPrompt(opts.botNames) },
        { inline_data: { mime_type: 'audio/ogg', data: opts.audio.toString('base64') } },
      ] }],
      // Thinking off (plan §1: the skill sets no budget, and 2.5 Flash thinks by default, which costs
      // latency on the hot path for no transcription benefit).
      generationConfig: { thinkingConfig: { thinkingBudget: 0 }, temperature: 0 },
    },
  })
  const parts = json?.candidates?.[0]?.content?.parts
  const text = Array.isArray(parts) ? parts.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('').trim() : ''
  return { text, ms: Date.now() - t0 }
}

/** Phrases a speech model emits for silence or noise. Compared after normalising case and punctuation. */
export const KNOWN_HALLUCINATIONS = [
  'thank you', 'thanks', 'thank you for watching', 'thanks for watching', 'you', 'bye', 'okay',
  'silence', 'no speech', 'inaudible', 'music', 'background noise', 'noise', 'unintelligible',
]

/** Classify a transcript before name matching: empty, bracketed noise ("[music]"), a known hallucination, or ok. */
export function classifyTranscript(text: string): 'ok' | 'empty' | 'noise' | 'hallucination' {
  const t = text.trim()
  if (!t) return 'empty'
  if (/^[\[(<*][^\])>*]*[\])>*]$/.test(t)) return 'noise'
  const norm = t.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '').replace(/\s+/g, ' ').trim()
  if (!norm) return 'noise'
  if (KNOWN_HALLUCINATIONS.includes(norm)) return 'hallucination'
  return 'ok'
}

export const DEFAULT_DIRECTOR_NOTES = [
  '- Vocal style: young woman, dry deadpan delivery, slightly weary, but perky',
  '- Dynamics: steady volume, no shouting, emphasis only on punchlines',
  '- Pace: confident, rapid with small beats between sentences',
  '- Accent: standard American, clipped consonants',
].join('\n')

/** The directed prompt (the voice-message skill's structure). `style` replaces the director's notes. */
export function ttsPrompt(text: string, style?: string | null): string {
  return [
    'AUDIO PROFILE: Single speaker, close mic, quiet room, no music.',
    '',
    'THE SCENE: A small dragon bot answers someone in a Discord voice channel.',
    '',
    "DIRECTOR'S NOTES:",
    style?.trim() ? style.trim() : DEFAULT_DIRECTOR_NOTES,
    '',
    'TRANSCRIPT:',
    text,
  ].join('\n')
}

/** Returns raw PCM: signed 16-bit little-endian, mono, at `rate` Hz (24 kHz from the current model). */
export async function synthesize(opts: {
  fetch: FetchLike
  keyFile: string | null
  model: string
  voice: string
  text: string
  style?: string | null
  timeoutMs?: number
}): Promise<{ pcm: Buffer; rate: number; ms: number }> {
  const t0 = Date.now()
  const json = await callGemini({
    fetch: opts.fetch,
    keyFile: opts.keyFile,
    model: opts.model,
    timeoutMs: opts.timeoutMs ?? 30_000,
    body: {
      contents: [{ parts: [{ text: ttsPrompt(opts.text, opts.style) }] }],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: opts.voice } } },
      },
    },
  })
  const parts: any[] = json?.candidates?.[0]?.content?.parts ?? []
  const audio = parts.find(p => p?.inlineData?.data)?.inlineData
  if (!audio) throw new Error(`gemini ${opts.model}: no audio in the response`)
  const rate = Number(/rate=(\d+)/.exec(String(audio.mimeType ?? ''))?.[1] ?? 24000) || 24000
  return { pcm: Buffer.from(String(audio.data), 'base64'), rate, ms: Date.now() - t0 }
}
