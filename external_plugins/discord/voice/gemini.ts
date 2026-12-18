/**
 * Gemini speech-to-text and text-to-speech (plan §2.3, §2.5).
 *
 * STT: generateContent on a Flash-Lite model (default gemini-3.5-flash-lite) with minimal thinking and a
 * NAME HINT built from the channel's voice.names, so the transcriber spells the bot's name the way the
 * matcher expects. TTS: the Interactions API (POST /v1beta/interactions?alt=sse, default model
 * gemini-3.8-flash-lite-tts), STREAMED: raw 24 kHz s16le PCM arrives in SSE events and is piped onward as
 * it comes, so playback starts before synthesis ends. Delivery is directed by ONE short style string (sent
 * only as annotations[0].style) plus angle-bracket tags and CAPS inside the transcript itself, which is
 * sent verbatim. Do NOT put director's notes in the text: the 3.8 TTS models read them aloud.
 *
 * THE KEY (decision 2): read from its file on EVERY call, sent ONLY as the `x-goog-api-key` header, never
 * put in a URL, never logged, never in an error. The file must be 0600 (no group/other bits). Errors
 * are built from the status and a bounded slice of the response body, and the key is scrubbed from that
 * slice anyway, because an upstream that echoes a request header back would otherwise hand it to the log.
 *
 * `fetch` is injected so the tests never reach Google.
 */

import { readFileSync, statSync } from 'fs'
import { PassThrough, type Readable } from 'stream'
import { personName, validVoiceName } from './names'

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{
  ok: boolean
  status: number
  text(): Promise<string>
  /** The streamed body (SSE). Real fetch always has it; a mock may omit it, and then text() is parsed whole. */
  body?: ReadableStream<Uint8Array> | null
}>

const API_ROOT = 'https://generativelanguage.googleapis.com/v1beta'
const API_BASE = `${API_ROOT}/models`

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
      throw new Error(aborted ? `gemini ${opts.model}: timed out after ${opts.timeoutMs} ms waiting for a response` : scrubKey(`gemini ${opts.model}: ${(e as Error)?.message ?? e}`, key))
    }
    let text: string
    try { text = await res.text() } catch (e) {
      throw new Error(ac.signal.aborted
        ? `gemini ${opts.model}: timed out after ${opts.timeoutMs} ms reading the response`
        : scrubKey(`gemini ${opts.model}: reading the response failed: ${(e as Error)?.message ?? e}`, key))
    }
    if (!res.ok) throw new Error(scrubKey(`gemini ${opts.model}: HTTP ${res.status}: ${text.slice(0, 300)}`, key))
    try { return JSON.parse(text) } catch { throw new Error(`gemini ${opts.model}: response was not JSON`) }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The transcription prompt, with a NAME HINT listing EVERY name the bot answers to (the channel's voice.names
 * AND the bot's own username / display name / server nickname). Measured on real clips: without a hint
 * the model heard "Test one" for "testclaw"; with a hint naming only "tinyclaw" it heard "this one" —
 * WORSE than no hint. So the list is never truncated and never just a default.
 *
 * `people` (the channel's humans, then others known in the server, at most STT_MAX_PEOPLE) are only names that may come
 * up: without them "celuhark, the user" was heard as "tell you hark the user" (2026-12-18).
 */
export const STT_MAX_PEOPLE = 40
export function sttPrompt(botNames: readonly string[], people: readonly string[] = []): string {
  const seen = new Set<string>()
  const names: string[] = []
  // Validated and normalised (lowercase, letters/digits/spaces only, ≤ 3 words): a name can never carry a quote
  // or an instruction into the prompt.
  for (const n of botNames.map(x => validVoiceName(x)).filter((x): x is string => x !== null)) {
    if (seen.has(n.toLowerCase())) continue
    seen.add(n.toLowerCase())
    names.push(n)
  }
  const hint = names.length
    ? ` Speakers may address a voice bot by name: ${names.map(n => `"${n}"`).join(' or ')} (spell it that way).`
    : ''
  const folk: string[] = []
  for (const n of people) {
    const p = personName(n)
    if (p === null || folk.length >= STT_MAX_PEOPLE || seen.has(p.toLowerCase())) continue
    seen.add(p.toLowerCase())
    folk.push(p)
  }
  const who = folk.length
    ? ` People they may mention: ${folk.map(n => `"${n}"`).join(', ')} (use one of these spellings only where that name is said).`
    : ''
  return `Transcribe this recording verbatim, every word that is spoken, from the first to the last.${hint}${who} ` +
    'If nobody speaks in it (silence, breathing, background noise), set speech to false and text to "".'
}

/**
 * Gemini 2.x takes a thinking BUDGET (2.5 Pro cannot go below 128); 3.x takes a thinking LEVEL. An alias with
 * no version in it (…-latest) gets no thinking config at all rather than a guess the API may reject.
 */
export function sttThinkingConfig(model: string): Record<string, unknown> | null {
  if (/^gemini-2\.\d+-pro/.test(model)) return { thinkingBudget: 128 }
  if (/^gemini-2\./.test(model)) return { thinkingBudget: 0 }
  if (/^gemini-[3-9]\./.test(model)) return { thinkingLevel: 'minimal' }
  return null
}

/** Output tokens an STT answer may use: 60 s of speech is well under 300 words. */
export const STT_MAX_OUTPUT_TOKENS = 1024
/** Longest transcript ever handed on (a model gone wrong must not deliver an essay). */
export const MAX_TRANSCRIPT_CHARS = 2000

/**
 * The answer is structured so that "nobody spoke" is something the model can SAY. Asked for plain text and told to
 * output nothing, it invented words 19 times out of 19 on a silent and a near-silent clip ("Tiny claw, set alarm for
 * 6:00 a.m."). With this prompt and schema: 0 of 30 on silence and noise, and 55 of 55 on 11 real clips came back
 * with words (2026-12-18).
 */
const STT_SCHEMA = {
  type: 'OBJECT',
  properties: { speech: { type: 'BOOLEAN' }, text: { type: 'STRING' } },
  required: ['speech', 'text'],
  propertyOrdering: ['speech', 'text'],
}

export async function transcribe(opts: {
  fetch: FetchLike
  keyFile: string | null
  model: string
  audio: Buffer
  botNames: readonly string[]
  people?: readonly string[]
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
        { text: sttPrompt(opts.botNames, opts.people) },
        { inline_data: { mime_type: 'audio/ogg', data: opts.audio.toString('base64') } },
      ] }],
      generationConfig: {
        maxOutputTokens: STT_MAX_OUTPUT_TOKENS,
        responseMimeType: 'application/json',
        responseSchema: STT_SCHEMA,
        ...(sttThinkingConfig(opts.model) ? { thinkingConfig: sttThinkingConfig(opts.model) } : {}),
      },
    },
  })
  // A refusal is not silence: a blocked prompt or a SAFETY/RECITATION finish must not read as "no speech", and
  // a MAX_TOKENS answer is a truncated transcript that must not be acted on.
  const block = json?.promptFeedback?.blockReason
  if (block) throw new Error(`gemini ${opts.model}: transcription blocked (${String(block)})`)
  const cand = json?.candidates?.[0]
  const finish = String(cand?.finishReason ?? '')
  if (finish && finish !== 'STOP' && finish !== 'FINISH_REASON_UNSPECIFIED') {
    throw new Error(`gemini ${opts.model}: transcription ended with ${finish}`)
  }
  const parts = cand?.content?.parts
  const answer = Array.isArray(parts) ? parts.map((p: any) => (typeof p?.text === 'string' && !p?.thought ? p.text : '')).join('').trim() : ''
  if (!answer) return { text: '', ms: Date.now() - t0 }
  let said: { speech?: unknown; text?: unknown }
  try { said = JSON.parse(answer) } catch { throw new Error(`gemini ${opts.model}: transcription was not the JSON asked for`) }
  const raw = said?.speech === true && typeof said.text === 'string' ? said.text.trim() : ''
  const text = raw.length > MAX_TRANSCRIPT_CHARS ? raw.slice(0, MAX_TRANSCRIPT_CHARS) : raw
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

// ── TTS (Interactions API, streamed) ───────────────────────────────────────────────────────────────

/** Non-verbal and pacing tags the TTS models perform when written <like this> at the moment they happen. */
export const TTS_TAGS = [
  'argh', 'breath', 'heavy breath', 'exhales', 'cackle', 'cheer', 'chuckle', 'chuckles', 'cough', 'cry', 'gasp',
  'giggle', 'groan', 'growl', 'grunt', 'grr', 'hiss', 'laugh', 'laughter', 'moan', 'pant', 'pff', 'phew', 'scream',
  'shout', 'shriek', 'sigh', 'sighs', 'sneeze', 'snicker', 'snort', 'sob', 'throat-clearing', 'tsk', 'whimper',
  'whispers', 'whispering', 'yawn', 'short pause', 'long pause',
] as const

export const DEFAULT_TTS_STYLE = 'dry deadpan, a little weary, quick'
export const MAX_STYLE_CHARS = 120

const TAG_ALT = TTS_TAGS.map(t => t.replace(/[-]/g, '\\-')).sort((a, b) => b.length - a.length).join('|')

/**
 * The transcript as sent: verbatim, EXCEPT that a known tag written in square brackets ("[sigh]", the old
 * format) becomes an angle-bracket tag, because the 3.8 models would otherwise say the word. Angle-bracket
 * tags, CAPS and punctuation pass through untouched.
 */
export function ttsTranscript(text: string): string {
  return text.replace(new RegExp(`\\[(${TAG_ALT})\\]`, 'gi'), (_m, t: string) => `<${t.toLowerCase()}>`)
}

/** For the text-chat mirror only: what was SAID, without the performance tags. */
export function stripTtsTags(text: string): string {
  // Known tags in either bracket, and ANY short <word word> in angle brackets: the model performs those rather
  // than reading them, so the chat copy should not show them either.
  return text.replace(new RegExp(`[<\\[](${TAG_ALT})[>\\]]`, 'gi'), ' ').replace(/<[a-z][a-z' -]{0,30}>/gi, ' ').replace(/[ \t]{2,}/g, ' ').replace(/ ([,.!?…])/g, '$1').trim()
}

export function validateStyle(style: string | null | undefined): string {
  const s = (style ?? '').replace(/\s+/g, ' ').trim()
  if (s.length > MAX_STYLE_CHARS) {
    throw new Error(`style must be ONE short phrase (≤ ${MAX_STYLE_CHARS} chars) for the whole delivery, e.g. "${DEFAULT_TTS_STYLE}" — put moments in the text as <sigh>/<short pause> tags and stress as CAPS`)
  }
  return s
}

export const TTS_SAMPLE_RATE = 24000

export function ttsRequestBody(o: { model: string; text: string; style: string; voice: string; stream: boolean }): Record<string, unknown> {
  const content: Record<string, unknown> = { type: 'text', text: ttsTranscript(o.text) }
  if (o.style) content.annotations = [{ type: 'speech_metadata', style: o.style }]
  return {
    model: o.model,
    input: [{ type: 'user_input', content: [content] }],
    response_format: { type: 'audio', mime_type: 'audio/l16', sample_rate: TTS_SAMPLE_RATE },
    generation_config: { speech_config: [{ voice: o.voice }] },
    stream: o.stream,
  }
}

export function interactionsUrl(stream: boolean): string {
  return `${API_ROOT}/interactions${stream ? '?alt=sse' : ''}`
}

/**
 * The audio in one SSE event. Audio is taken ONLY from delta events (`event_type` "step.delta", as the
 * Interactions API documents; any "*.delta" is accepted), from the event's `delta` — never from start,
 * complete or summary events, which may repeat what was already streamed.
 */
export function audioChunksIn(ev: unknown): string[] {
  const e = ev as { event_type?: unknown; delta?: unknown } | null
  if (!e || typeof e !== 'object') return []
  if (typeof e.event_type !== 'string' || !/(^|\.)delta$/i.test(e.event_type)) return []
  const out: string[] = []
  const walk = (v: unknown, depth: number): void => {
    if (depth > 8 || v === null || typeof v !== 'object') return
    if (Array.isArray(v)) { for (const x of v) walk(x, depth + 1); return }
    const o = v as Record<string, unknown>
    if (o.type === 'audio' && typeof o.data === 'string') { out.push(o.data); return }
    for (const k of Object.keys(o)) walk(o[k], depth + 1)
  }
  walk(e.delta, 0)
  return out
}

/** Our own abort (stop, barge-in, leave): callers treat it as expected, not as an error to log. */
export class TtsAborted extends Error {}

export type TtsStream = {
  /** Raw s16le mono PCM at `rate`, written as the SSE events arrive. Pipe it to ffmpeg. */
  pcm: Readable
  rate: number
  /** ms from the request to the first audio bytes. */
  firstAudioMs: number
  /** Resolves when synthesis has finished (bytes of PCM); rejects on a mid-stream error. */
  done: Promise<{ bytes: number; ms: number }>
  /** Abort the request (stop / barge-in). */
  abort(): void
}

/**
 * Stream TTS. Resolves once the FIRST audio has arrived (so a failure before any audio is this call's
 * error); the rest keeps flowing into `pcm`. Key: header only, as everywhere.
 */
export async function synthesizeStream(opts: {
  fetch: FetchLike
  keyFile: string | null
  model: string
  voice: string
  text: string
  style?: string | null
  firstAudioTimeoutMs?: number
  totalTimeoutMs?: number
}): Promise<TtsStream> {
  const key = readGeminiKey(opts.keyFile)
  const style = validateStyle(opts.style)
  const t0 = Date.now()
  const ac = new AbortController()
  const total = setTimeout(() => ac.abort(), opts.totalTimeoutMs ?? 120_000)
  let firstTimer: ReturnType<typeof setTimeout> | null = setTimeout(() => ac.abort(), opts.firstAudioTimeoutMs ?? 15_000)
  const fail = (msg: string) => new Error(scrubKey(`gemini ${opts.model}: ${msg}`, key))
  let res
  try {
    res = await opts.fetch(interactionsUrl(true), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'x-goog-api-key': key },
      body: JSON.stringify(ttsRequestBody({ model: opts.model, text: opts.text, style, voice: opts.voice, stream: true })),
      signal: ac.signal,
    })
  } catch (e) {
    clearTimeout(total); if (firstTimer) clearTimeout(firstTimer)
    throw ac.signal.aborted ? fail('timed out waiting for audio') : fail(String((e as Error)?.message ?? e))
  }
  if (!res.ok) {
    clearTimeout(total); if (firstTimer) clearTimeout(firstTimer)
    throw fail(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 300)}`)
  }
  const pcm = new PassThrough()
  // A mid-stream failure is reported through `done`; the stream is destroyed with it so ffmpeg's stdin ends,
  // but an unconsumed stream (cancelled before playback) must not turn that into an uncaught 'error'.
  pcm.on('error', () => {})
  let bytes = 0
  let resolveFirst!: (ms: number) => void, rejectFirst!: (e: Error) => void
  const first = new Promise<number>((a, b) => { resolveFirst = a; rejectFirst = b })
  let gotFirst = false
  let userAborted = false
  const onEvent = (data: string) => {
    if (!data || data === '[DONE]') return
    let ev: unknown
    try { ev = JSON.parse(data) } catch { return }
    const err = (ev as { error?: { message?: unknown } } | null)?.error
    if (err) throw fail(`stream error: ${String(err.message ?? JSON.stringify(err)).slice(0, 300)}`)
    for (const b64 of audioChunksIn(ev)) {
      const buf = Buffer.from(b64, 'base64')
      if (buf.length === 0) continue
      bytes += buf.length
      pcm.write(buf)
      if (!gotFirst) { gotFirst = true; if (firstTimer) { clearTimeout(firstTimer); firstTimer = null } ; resolveFirst(Date.now() - t0) }
    }
  }
  const pump = async (): Promise<{ bytes: number; ms: number }> => {
    let buffered = ''
    const flushEvents = (final: boolean) => {
      const parts = buffered.split(/\r?\n\r?\n/)
      buffered = final ? '' : parts.pop() ?? ''
      for (const part of parts) {
        const data = part.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).replace(/^ /, '')).join('\n')
        onEvent(data)
      }
    }
    if (res.body) {
      const reader = res.body.getReader()
      const dec = new TextDecoder()
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffered += dec.decode(value, { stream: true })
          flushEvents(false)
        }
      } catch (e) {
        // An error event (or anything else) ends OUR side of the stream: release the connection, don't leave
        // the server streaming into a reader nobody reads.
        try { await reader.cancel() } catch {}
        ac.abort()
        throw e
      }
      buffered += dec.decode()
    } else {
      buffered = await res.text()
    }
    flushEvents(true)
    return { bytes, ms: Date.now() - t0 }
  }
  const done = pump().then(r => {
    clearTimeout(total); if (firstTimer) clearTimeout(firstTimer)
    if (!gotFirst) throw fail('the response held no audio')
    pcm.end()
    return r
  }, e => {
    clearTimeout(total); if (firstTimer) clearTimeout(firstTimer)
    const err = e instanceof Error && e.message.startsWith(`gemini ${opts.model}`) ? e
      : userAborted ? new TtsAborted(`gemini ${opts.model}: aborted`)
      : ac.signal.aborted ? fail(gotFirst ? 'stream timed out' : 'timed out waiting for audio')
      : fail(String((e as Error)?.message ?? e))
    pcm.destroy(err)
    throw err
  })
  done.catch(e => rejectFirst(e as Error))
  const firstAudioMs = await first
  return { pcm, rate: TTS_SAMPLE_RATE, firstAudioMs, done, abort: () => { userAborted = true; ac.abort() } }
}

/** Whole-clip TTS (the Phase 0 spike): the stream, collected. */
export async function synthesize(opts: Parameters<typeof synthesizeStream>[0]): Promise<{ pcm: Buffer; rate: number; ms: number }> {
  const t0 = Date.now()
  const s = await synthesizeStream(opts)
  const parts: Buffer[] = []
  s.pcm.on('data', (c: Buffer) => parts.push(c))
  await s.done
  return { pcm: Buffer.concat(parts), rate: s.rate, ms: Date.now() - t0 }
}
