import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { readGeminiKey, transcribe, synthesize, scrubKey, classifyTranscript, modelUrl, type FetchLike } from './gemini'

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
  test('thinking is off, the audio is inline Ogg, and the prompt names the bot', async () => {
    const m = mockFetch(() => ({ status: 200, body: sttOk('x') }))
    await transcribe({ fetch: m.fetch, keyFile, model: 'gemini-2.5-flash', audio: Buffer.from([1, 2, 3]), botNames: ['tinyclaw', 'tiny claw'] })
    const b = m.calls[0]!.body
    expect(b.generationConfig.thinkingConfig.thinkingBudget).toBe(0)
    expect(b.contents[0].parts[1].inline_data).toEqual({ mime_type: 'audio/ogg', data: Buffer.from([1, 2, 3]).toString('base64') })
    expect(b.contents[0].parts[0].text).toContain('"tinyclaw"')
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

describe('synthesize', () => {
  test('returns the PCM and its rate; key only in the header; voice and directed prompt in the body', async () => {
    const pcm = Buffer.from([0, 1, 2, 3])
    const m = mockFetch(() => ({ status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'audio/L16;codec=pcm;rate=24000', data: pcm.toString('base64') } }] } }] }) }))
    const r = await synthesize({ fetch: m.fetch, keyFile, model: 'gemini-3.1-flash-tts-preview', voice: 'Leda', text: 'hello there' })
    expect(r.pcm.equals(pcm)).toBe(true)
    expect(r.rate).toBe(24000)
    const c = m.calls[0]!
    expect(c.url).not.toContain(FAKE_KEY)
    expect(c.headers['x-goog-api-key']).toBe(FAKE_KEY)
    expect(c.body.generationConfig.speechConfig.voiceConfig.prebuiltVoiceConfig.voiceName).toBe('Leda')
    expect(c.body.contents[0].parts[0].text).toContain('TRANSCRIPT:\nhello there')
  })
  test('no audio in the response is an error', async () => {
    const m = mockFetch(() => ({ status: 200, body: JSON.stringify({ candidates: [{ content: { parts: [{ text: 'nope' }] } }] }) }))
    await expect(synthesize({ fetch: m.fetch, keyFile, model: 'm', voice: 'Leda', text: 'x' })).rejects.toThrow('no audio')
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
