import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readGeminiKey, transcribe, synthesize, synthesizeStream, scrubKey, classifyTranscript, modelUrl, sttPrompt, ttsTranscript, stripTtsTags, audioChunksIn, validateStyle, TTS_TAGS, type FetchLike } from './gemini'

// A FAKE key, and a mocked fetch: nothing here ever reaches Google.
const FAKE_KEY = 'AIzaFAKE-test-key-0123456789abcdef'
let dir = ''
let keyFile = ''

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'voice-gemini-'))
  keyFile = join(dir, 'voice.key')
  writeFileSync(keyFile, `# voice key\nGEMINI_API_KEY="${FAKE_KEY}"\n`, { mode: 0o600 })
  chmodSync(keyFile, 0o600)
})
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

type Call = { url: string; headers: Record<string, string>; body: any }
function mockFetch(respond: (c: Call) => { status: number; body: string }): { fetch: FetchLike; calls: Call[] } {
  const calls: Call[] = []
  const fetch: FetchLike = async (url, init) => {
    const c = { url, headers: init.headers, body: JSON.parse(init.body) }
    calls.push(c)
    const r = respond(c)
    return { ok: r.status >= 200 && r.status < 300, status: r.status, text: async () => r.body }
  }
  return { fetch, calls }
}
const sttOk = (text: string) => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })

describe('key file', () => {
  test('reads GEMINI_API_KEY (quoted, export, or a bare single line)', () => {
    expect(readGeminiKey(keyFile)).toBe(FAKE_KEY)
    const bare = join(dir, 'bare.key')
    writeFileSync(bare, `${FAKE_KEY}\n`, { mode: 0o600 })
    expect(readGeminiKey(bare)).toBe(FAKE_KEY)
    const exp = join(dir, 'exp.key')
    writeFileSync(exp, `export GEMINI_API_KEY=${FAKE_KEY}\n`, { mode: 0o600 })
    expect(readGeminiKey(exp)).toBe(FAKE_KEY)
  })
  test('refuses a group/other-readable key file, and never puts the key in the error', () => {
    const loose = join(dir, 'loose.key')
    writeFileSync(loose, `GEMINI_API_KEY=${FAKE_KEY}\n`)
    chmodSync(loose, 0o644)
    let msg = ''
    try { readGeminiKey(loose) } catch (e) { msg = (e as Error).message }
    expect(msg).toContain('chmod 600')
    expect(msg).not.toContain(FAKE_KEY)
  })
  test('unset / missing / no key line: a clear "not configured" error', () => {
    expect(() => readGeminiKey(null)).toThrow('not configured')
    expect(() => readGeminiKey(join(dir, 'nope'))).toThrow('missing')
    const other = join(dir, 'other.key')
    writeFileSync(other, 'OTHER=1\nMORE=2\n', { mode: 0o600 })
    expect(() => readGeminiKey(other)).toThrow('no GEMINI_API_KEY')
  })
})

describe('transcribe', () => {
  test('the key goes ONLY in the x-goog-api-key header — never in the URL or body', async () => {
    const m = mockFetch(() => ({ status: 200, body: sttOk('tinyclaw what time is it') }))
    const r = await transcribe({ fetch: m.fetch, keyFile, model: 'gemini-2.5-flash', audio: Buffer.from('OggS fake'), botNames: ['tinyclaw'] })
    expect(r.text).toBe('tinyclaw what time is it')
    expect(m.calls.length).toBe(1)
    const c = m.calls[0]!
    expect(c.url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent')
    expect(c.url).not.toContain(FAKE_KEY)
    expect(c.url).not.toMatch(/[?&]key=/)
    expect(c.headers['x-goog-api-key']).toBe(FAKE_KEY)
    expect(JSON.stringify(c.body)).not.toContain(FAKE_KEY)
  })
  test('3.x model: thinkingLevel minimal; 2.x: thinkingBudget 0; audio inline Ogg; the NAME HINT from voice.names', async () => {
    const m = mockFetch(() => ({ status: 200, body: sttOk('x') }))
    await transcribe({ fetch: m.fetch, keyFile, model: 'gemini-3.5-flash-lite', audio: Buffer.from([1, 2, 3]), botNames: ['tinyclaw', 'tiny claw'] })
    await transcribe({ fetch: m.fetch, keyFile, model: 'gemini-2.5-flash', audio: Buffer.from([1]), botNames: ['tinyclaw'] })
    const b = m.calls[0]!.body
    expect(b.generationConfig.thinkingConfig).toEqual({ thinkingLevel: 'minimal' })
    expect(m.calls[1]!.body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 })
    expect(b.contents[0].parts[1].inline_data).toEqual({ mime_type: 'audio/ogg', data: Buffer.from([1, 2, 3]).toString('base64') })
    expect(b.contents[0].parts[0].text).toBe('Transcribe this speech verbatim; output only the words. Speakers may address a voice bot by name: "tinyclaw" or "tiny claw" (spell it that way). If there is no speech, output nothing.')
    expect(sttPrompt([])).toBe('Transcribe this speech verbatim; output only the words. If there is no speech, output nothing.')
    // EVERY name, never truncated (a partial hint made "testclaw" come back as "this one").
    const many = ['testclaw', 'test claw', 'tinyclaw', 'tiny claw', 'claw bot', 'Test Claw', 'the dragon']
    const p = sttPrompt(many)
    for (const n of ['testclaw', 'test claw', 'tinyclaw', 'tiny claw', 'claw bot', 'the dragon']) expect(p).toContain(`"${n}"`)
    expect(p.split('"Test Claw"').length - 1).toBe(0)   // a case-only duplicate is listed once
  })
  test('an HTTP error that ECHOES the key is scrubbed before it becomes an error message', async () => {
    const m = mockFetch(() => ({ status: 403, body: `{"error":"API key ${FAKE_KEY} not valid; see ?key=${FAKE_KEY}"}` }))
    let msg = ''
    try { await transcribe({ fetch: m.fetch, keyFile, model: 'gemini-2.5-flash', audio: Buffer.from('a'), botNames: [] }) } catch (e) { msg = (e as Error).message }
    expect(msg).toContain('HTTP 403')
    expect(msg).not.toContain(FAKE_KEY)
  })
  test('a network error carrying the key is scrubbed too; a timeout says so', async () => {
    const boom: FetchLike = async () => { throw new Error(`connect failed for x-goog-api-key: ${FAKE_KEY}`) }
    let msg = ''
    try { await transcribe({ fetch: boom, keyFile, model: 'm', audio: Buffer.from('a'), botNames: [] }) } catch (e) { msg = (e as Error).message }
    expect(msg).not.toContain(FAKE_KEY)
    const hang: FetchLike = (_u, init) => new Promise((_, rej) => init.signal?.addEventListener('abort', () => rej(new Error('aborted'))))
    let t = ''
    try { await transcribe({ fetch: hang, keyFile, model: 'm', audio: Buffer.from('a'), botNames: [], timeoutMs: 30 }) } catch (e) { t = (e as Error).message }
    expect(t).toContain('timed out')
  })
  test('the key is read at the point of use: rotating the file takes effect on the next call', async () => {
    const rot = join(dir, 'rot.key')
    writeFileSync(rot, 'GEMINI_API_KEY=first-fake\n', { mode: 0o600 })
    const m = mockFetch(() => ({ status: 200, body: sttOk('ok') }))
    await transcribe({ fetch: m.fetch, keyFile: rot, model: 'm', audio: Buffer.from('a'), botNames: [] })
    writeFileSync(rot, 'GEMINI_API_KEY=second-fake\n', { mode: 0o600 })
    await transcribe({ fetch: m.fetch, keyFile: rot, model: 'm', audio: Buffer.from('a'), botNames: [] })
    expect(m.calls.map(c => c.headers['x-goog-api-key'])).toEqual(['first-fake', 'second-fake'])
  })
  test('a model id cannot inject a path or query', () => {
    expect(() => modelUrl('gemini/../x?key=1')).toThrow()
  })
})

/** A mocked streamed response: SSE text split into arbitrary byte chunks, optionally held open. */
function sseFetch(events: unknown[], opts: { split?: number; hold?: Promise<void>; status?: number } = {}) {
  const calls: Array<{ url: string; headers: Record<string, string>; body: any }> = []
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers, body: JSON.parse(init.body) })
    const text = events.map(e => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('')
    const bytes = new TextEncoder().encode(text)
    const n = opts.split ?? 7
    const body = new ReadableStream<Uint8Array>({
      async start(ctrl) {
        // First event alone, so a test can observe "first audio before the stream ends".
        const firstEnd = text.indexOf('\n\n') + 2
        ctrl.enqueue(bytes.slice(0, firstEnd))
        if (opts.hold) await opts.hold
        for (let i = firstEnd; i < bytes.length; i += n) ctrl.enqueue(bytes.slice(i, i + n))
        ctrl.close()
      },
    })
    return { ok: (opts.status ?? 200) < 300, status: opts.status ?? 200, text: async () => text, body }
  }
  return { fetch, calls }
}
const audioEv = (pcm: Buffer) => ({ event_type: 'content.delta', delta: { type: 'audio', data: pcm.toString('base64') } })

describe('TTS: Interactions API, streamed', () => {
  test('request: /v1beta/interactions?alt=sse, key header only, transcript in text VERBATIM, style ONLY in annotations[0].style', async () => {
    const m = sseFetch([audioEv(Buffer.from([1, 0, 2, 0]))])
    const text = '<sigh> I said NO -- fine... <short pause> you win. <chuckle>'
    await synthesize({ fetch: m.fetch, keyFile, model: 'gemini-3.8-flash-lite-tts', voice: 'Leda', text, style: 'dry deadpan, a little weary, quick' })
    const c = m.calls[0]!
    expect(c.url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions?alt=sse')
    expect(c.url).not.toContain(FAKE_KEY)
    expect(c.headers['x-goog-api-key']).toBe(FAKE_KEY)
    expect(JSON.stringify(c.body)).not.toContain(FAKE_KEY)
    expect(c.body).toEqual({
      model: 'gemini-3.8-flash-lite-tts',
      input: [{ type: 'user_input', content: [{ type: 'text', text, annotations: [{ type: 'speech_metadata', style: 'dry deadpan, a little weary, quick' }] }] }],
      response_format: { type: 'audio', mime_type: 'audio/l16', sample_rate: 24000 },
      generation_config: { speech_config: [{ voice: 'Leda' }] },
      stream: true,
    })
    // The style appears nowhere else in the body.
    expect(JSON.stringify(c.body).split('dry deadpan').length - 1).toBe(1)
  })
  test('no angle-bracket tag is ever stripped from the transcript; square-bracket tags become angle tags', () => {
    for (const tag of TTS_TAGS) expect(ttsTranscript(`a <${tag}> b`)).toBe(`a <${tag}> b`)
    expect(ttsTranscript('<sigh> <not-a-tag> 3 < 4 and 5 > 2')).toBe('<sigh> <not-a-tag> 3 < 4 and 5 > 2')
    expect(ttsTranscript('[sigh] fine. [long pause] [Laugh]')).toBe('<sigh> fine. <long pause> <laugh>')
    expect(ttsTranscript('[not a tag] stays')).toBe('[not a tag] stays')
  })
  test('empty style → no annotations at all; a paragraph of direction is refused', async () => {
    const m = sseFetch([audioEv(Buffer.from([1, 0]))])
    await synthesize({ fetch: m.fetch, keyFile, model: 'm', voice: 'Leda', text: 'hi', style: '' })
    expect(m.calls[0]!.body.input[0].content[0]).toEqual({ type: 'text', text: 'hi' })
    expect(() => validateStyle('Vocal style: young woman, dry deadpan delivery, slightly weary, but perky. Dynamics: steady volume, no shouting, emphasis only on punchlines.')).toThrow('ONE short phrase')
  })
  test('streams: resolves at the FIRST audio while the rest is still coming; PCM arrives whole and in order across split reads', async () => {
    const a = Buffer.from([1, 2, 3, 4]), b = Buffer.from([5, 6, 7, 8, 9, 10])
    let release!: () => void
    const hold = new Promise<void>(r => { release = r })
    const m = sseFetch([audioEv(a), { event_type: 'content.delta', delta: { type: 'text', text: 'ignored' } }, audioEv(b), '[DONE]'], { hold, split: 3 })
    const st = await synthesizeStream({ fetch: m.fetch, keyFile, model: 'm', voice: 'Leda', text: 'x' })
    expect(st.rate).toBe(24000)
    const got: Buffer[] = []
    st.pcm.on('data', (c: Buffer) => got.push(c))
    await new Promise(r => setTimeout(r, 10))
    expect(Buffer.concat(got).equals(a)).toBe(true)     // first audio is out before the stream finished
    release()
    const d = await st.done
    expect(d.bytes).toBe(10)
    expect(Buffer.concat(got).equals(Buffer.concat([a, b]))).toBe(true)
  })
  test('a summary event (interaction complete) repeating the audio is not played twice', () => {
    expect(audioChunksIn({ event_type: 'interaction.complete', interaction: { outputs: [{ type: 'audio', data: 'AAAA' }] } })).toEqual([])
    expect(audioChunksIn({ event_type: 'content.delta', delta: { type: 'audio', data: 'AAAA' } })).toEqual(['AAAA'])
    expect(audioChunksIn({ steps: [{ type: 'model_output', content: [{ type: 'audio', data: 'BB' }] }] })).toEqual(['BB'])
  })
  test('errors: HTTP error scrubbed; an error event before audio rejects; no audio at all rejects', async () => {
    const bad = sseFetch([], { status: 403 })
    const badFetch: FetchLike = async (u, i) => ({ ...(await bad.fetch(u, i)), text: async () => `bad key ${FAKE_KEY}` })
    let msg = ''
    try { await synthesizeStream({ fetch: badFetch, keyFile, model: 'm', voice: 'Leda', text: 'x' }) } catch (e) { msg = (e as Error).message }
    expect(msg).toContain('HTTP 403')
    expect(msg).not.toContain(FAKE_KEY)
    await expect(synthesizeStream({ fetch: sseFetch([{ error: { message: 'quota' } }]).fetch, keyFile, model: 'm', voice: 'Leda', text: 'x' })).rejects.toThrow('stream error: quota')
    await expect(synthesizeStream({ fetch: sseFetch([{ event_type: 'content.delta', delta: { type: 'text', text: 'no' } }]).fetch, keyFile, model: 'm', voice: 'Leda', text: 'x' })).rejects.toThrow('no audio')
  })
  test('the mirror drops performance tags (chat copy only) and keeps CAPS', () => {
    expect(stripTtsTags('<sigh> I said NO. <long pause> fine <chuckle>.')).toBe('I said NO. fine.')
  })
})

describe('scrubKey / classifyTranscript', () => {
  test('scrubKey removes the key and any key= query value', () => {
    expect(scrubKey(`a ${FAKE_KEY} b https://x/y?key=zzz&v=1`, FAKE_KEY)).toBe('a [redacted] b https://x/y?key=[redacted]&v=1')
  })
  test('empty, bracketed noise and known hallucinations are not speech', () => {
    expect(classifyTranscript('  ')).toBe('empty')
    expect(classifyTranscript('[music]')).toBe('noise')
    expect(classifyTranscript('(background noise)')).toBe('noise')
    expect(classifyTranscript('Thank you.')).toBe('hallucination')
    expect(classifyTranscript('Thanks for watching!')).toBe('hallucination')
    expect(classifyTranscript('tinyclaw thank you')).toBe('ok')
  })
})
