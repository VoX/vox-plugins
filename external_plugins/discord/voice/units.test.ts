import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { ensureQaDir, gitWorkTreeOf, loadVoiceConfig } from './config'
import { parseVoiceSettings, resolveVoicePolicy, voiceSpeakerAllowed, voiceDunkVerdict, VOICE_DEFAULTS } from './access'
import { VoiceIdAllocator, isVoiceMessageId, voiceIdChannel, voiceIdDecision, MESSAGE_ID_ARGS } from './ids'
import { chunkForTts, splitSentences } from './text'
import { QaLog } from './qa'
import { ADMIN_TOOL_DEFS } from '../admin'
import { VOICE_TOOL_DEFS, VOICE_INSTRUCTIONS } from './tools'
import { TTS_TAGS } from './gemini'
import { setGroupVoice } from '../lib'

let dir = ''
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'voice-units-')) })
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

describe('QA dir placement', () => {
  test('refused inside a git work tree (a .git dir), including a not-yet-existing subdir', () => {
    const repo = join(dir, 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    expect(gitWorkTreeOf(join(repo, 'a', 'b'))).toBe(repo)
    expect(() => ensureQaDir(join(repo, 'state', 'voice'))).toThrow('inside the git work tree')
    expect(existsSync(join(repo, 'state'))).toBe(false)  // refused BEFORE anything was created
  })
  test('refused inside a linked worktree (.git is a FILE there)', () => {
    const wt = join(dir, 'wt')
    mkdirSync(wt, { recursive: true })
    writeFileSync(join(wt, '.git'), 'gitdir: /elsewhere\n')
    expect(() => ensureQaDir(join(wt, 'qa'))).toThrow('inside the git work tree')
  })
  test('refused through a symlink that points into a repo', () => {
    const repo = join(dir, 'repo2')
    mkdirSync(join(repo, '.git'), { recursive: true })
    mkdirSync(join(repo, 'data'))
    const link = join(dir, 'qa-link')
    symlinkSync(join(repo, 'data'), link)
    expect(() => ensureQaDir(link)).toThrow('git work tree')
  })
  test('accepted outside any repo: created 0700; relative paths refused', () => {
    const ok = join(dir, 'plain', 'qa')
    expect(gitWorkTreeOf(ok)).toBeNull()
    ensureQaDir(ok)
    expect(statSync(ok).mode & 0o777).toBe(0o700)
    expect(() => ensureQaDir('relative/qa')).toThrow('absolute')
  })
  test('the default QA dir is ~/.local/state/claude-voice/<bot>, outside the bot dir', () => {
    const c = loadVoiceConfig({ DISCORD_VOICE: '1', BOT_SESSION_NAME: 'tiny/claw' }, { claudeHome: '/h/claude-discord/tinyclaw/.claude', home: '/h', uid: 1000 })
    expect(c.qaDir).toBe('/h/.local/state/claude-voice/tiny_claw')
    expect(c.mediaRoots[0]).toBe('/h/claude-discord/tinyclaw/media')
    expect(c.dailyMinutes).toBe(120)
    expect(c.qaDays).toBe(30)
    expect(c.qaAudioDays).toBe(7)
    expect(c.keyFile).toBeNull()
    expect(loadVoiceConfig({}, { claudeHome: '/x', home: '/h' }).enabled).toBe(false)
    expect(loadVoiceConfig({ DISCORD_VOICE: 'true' }, { claudeHome: '/x', home: '/h' }).enabled).toBe(false) // exactly "1"
  })
})

describe('voice access', () => {
  const VC = '700000000000000001', G = '700000000000000009'
  const ref = { id: VC, isThread: false, guildId: G }
  test('defaults: off unless enabled === true; deliver addressed; bargeIn answered; mirror on; qa on; audio off', () => {
    expect(parseVoiceSettings(undefined)).toEqual(VOICE_DEFAULTS)
    expect(parseVoiceSettings({ enabled: 'yes' }).enabled).toBe(false)
    const s = parseVoiceSettings({ enabled: true })
    expect(s).toEqual({ ...VOICE_DEFAULTS, enabled: true })
    expect(parseVoiceSettings({ enabled: true, qaAudio: 'true', context: 1 }).qaAudio).toBe(false)
  })
  test('channel entry wins outright over the guild entry (no merging), like the text gate', () => {
    const access = {
      groups: { [VC]: { requireMention: true, allowFrom: [] } },
      guilds: { [G]: { requireMention: true, allowFrom: [], voice: { enabled: true } } },
    }
    expect(resolveVoicePolicy(access, ref)).toBeNull()
    const viaGuild = resolveVoicePolicy({ groups: {}, guilds: access.guilds }, ref)
    expect(viaGuild?.source).toBe('guild')
    const own = resolveVoicePolicy({ groups: { [VC]: { requireMention: true, allowFrom: ['1'], voice: { enabled: true, names: ['claw'] } } } }, ref)
    expect(own?.settings.names).toEqual(['claw'])
    expect(own?.allowFrom).toEqual(['1'])
    expect(resolveVoicePolicy({ groups: {} }, ref)).toBeNull()
  })
  test('speaker filter: empty allowFrom = everyone', () => {
    expect(voiceSpeakerAllowed({ allowFrom: [] }, 'x')).toBe(true)
    expect(voiceSpeakerAllowed({ allowFrom: ['a'] }, 'x')).toBe(false)
  })
  test('id-based dunk: a NAME match passes allow_mentions; a follow-up does not', () => {
    expect(voiceDunkVerdict(null, false)).toBe('pass')
    expect(voiceDunkVerdict({ until: null }, true)).toBe('dunked')
    expect(voiceDunkVerdict({ until: null, allow_mentions: true }, true)).toBe('pass')
    expect(voiceDunkVerdict({ until: null, allow_mentions: true }, false)).toBe('dunked')
  })
  test('setGroupVoice (the /access voice option) keeps other voice fields and the text policy', () => {
    const p: any = { requireMention: false, allowFrom: ['1'], voice: { enabled: false, names: ['claw'] } }
    setGroupVoice(p, true)
    expect(p).toEqual({ requireMention: false, allowFrom: ['1'], voice: { enabled: true, names: ['claw'] } })
    const q: any = { requireMention: true, allowFrom: [] }
    setGroupVoice(q, true)
    expect(q.voice).toEqual({ enabled: true })
  })
})

describe('synthetic ids', () => {
  test('v-<channel>-<boot>-<seq>, unique per process boot', () => {
    const a = new VoiceIdAllocator('abc123'), b = new VoiceIdAllocator()
    expect(a.next('123456789012345678')).toBe('v-123456789012345678-abc123-1')
    expect(a.next('123456789012345678')).toBe('v-123456789012345678-abc123-2')
    expect(b.boot).not.toBe(a.boot)
    expect(voiceIdChannel('v-123456789012345678-abc123-2')).toBe('123456789012345678')
    expect(isVoiceMessageId('123')).toBe(false)
  })

  // EVERY tool that takes a message id: the server's own (read from server.ts source, so a new tool cannot
  // be added without being classified here) and the admin tools (from their real schemas).
  function serverMessageIdTools(): string[] {
    const src = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8')
    const start = src.indexOf('mcp.setRequestHandler(ListToolsRequestSchema')
    const end = src.indexOf('...ADMIN_TOOL_DEFS', start)
    const block = src.slice(start, end)
    const parts = block.split(/\n {6}name: '/).slice(1)
    return parts.filter(p => /\b(message_id|message_ids|reply_to)\b\s*:/.test(p.split(/\n {4}\},?\n/)[0]!)).map(p => p.slice(0, p.indexOf("'")))
  }
  test('every message-id tool is classified (server.ts + admin.ts)', () => {
    const admin = ADMIN_TOOL_DEFS.filter(d => {
      const props = (d.inputSchema as { properties?: Record<string, unknown> }).properties ?? {}
      return 'message_id' in props || 'message_ids' in props || 'reply_to' in props
    }).map(d => d.name)
    const all = [...new Set([...serverMessageIdTools(), ...admin])]
    expect(all.length).toBeGreaterThanOrEqual(12)
    expect(all.filter(t => !(t in MESSAGE_ID_ARGS))).toEqual([])
  })
  test('reply-ish tools strip a v- reply_to; tools acting ON a message refuse it; real ids pass', () => {
    const v = 'v-123456789012345678-abc-1'
    for (const [tool, spec] of Object.entries(MESSAGE_ID_ARGS)) {
      const arg = spec.args[0]!
      const d = voiceIdDecision(tool, { [arg]: arg === 'message_ids' ? ['1', v] : v })
      expect(d.action).toBe(spec.mode)
      expect(voiceIdDecision(tool, { [arg]: arg === 'message_ids' ? ['123'] : '123' }).action).toBe('pass')
    }
    expect(voiceIdDecision('reply', { reply_to: v })).toEqual({ action: 'strip', arg: 'reply_to', voiceId: v })
    expect(voiceIdDecision('react', { message_id: v }).action).toBe('refuse')
    expect(voiceIdDecision('lookup', { query: v }).action).toBe('pass')
  })
})

describe('TTS chunking', () => {
  // Nothing is ever dropped or rewritten: the chunks, re-joined, ARE the input (whitespace at cuts aside).
  const same = (chunks: string[], text: string) => expect(chunks.join(' ').replace(/\s+/g, ' ')).toBe(text.trim().replace(/\s+/g, ' '))
  test('short text is one chunk, verbatim', () => {
    expect(chunkForTts('it is 4pm. go to bed.')).toEqual(['it is 4pm. go to bed.'])
  })
  test('decimals, versions, domains, times, e.g., ellipses and bare punctuation are never altered', () => {
    for (const t of ['it is 72.5 degrees and gemini 3.5 is fine', 'update to v1.2.3 from example.com today', 'pick one, e.g. the red one',
      '...fine. whatever.', 'hm. ... ok then.', '?!', 'ok. <sigh> fine.', 'meet at 6.30 tonight']) {
      expect(chunkForTts(t, 600)).toEqual([t])
      same(splitSentences(t), t)
    }
    // Even when the text must be cut, a decimal or a version is not a cut point.
    const long = 'The reading was 72.5 degrees. ' + 'Version v1.2.3 is out, e.g. on example.com today. '.repeat(20)
    const ch = chunkForTts(long, 120)
    same(ch, long)
    expect(ch.some(c => /72\.$/.test(c) || /^5 /.test(c))).toBe(false)
    expect(ch.every(c => c.length <= 120)).toBe(true)
  })
  test('a cut never falls inside a <tag> (two-word tags included)', () => {
    const words = 'blah '.repeat(118) + 'blah'
    for (let pad = 0; pad < 10; pad++) {
      const t = words.slice(0, 594 - pad) + ' <long pause> and the rest of it goes on here.'
      const ch = chunkForTts(t, 600)
      same(ch, t)
      for (const c of ch) expect((c.match(/</g) ?? []).length).toBe((c.match(/>/g) ?? []).length)
    }
  })
  test('chunks are packed: the first is not a lone short sentence; each ≤ max; cuts at sentence ends when possible', () => {
    const body = 'This is a fairly ordinary sentence that goes on for a while. '.repeat(10)
    const ch = chunkForTts('Yeah. ' + body, 600)
    expect(ch[0]!.startsWith('Yeah. This is')).toBe(true)
    expect(ch.every(c => c.length <= 600)).toBe(true)
    expect(ch.every(c => /[.!?…]$/.test(c))).toBe(true)
    same(ch, 'Yeah. ' + body)
  })
  test('a run-on sentence is cut at spaces, never mid-word when avoidable', () => {
    const long = Array.from({ length: 60 }, (_, i) => `word${i}`).join(' ')
    const chunks = chunkForTts(long, 50)
    expect(chunks.every(c => c.length <= 50)).toBe(true)
    expect(chunks.join(' ')).toBe(long)
  })
  test('sentence split keeps punctuation and quotes', () => {
    expect(splitSentences('Hi! "Really?" Yes… ok')).toEqual(['Hi!', '"Really?"', 'Yes…', 'ok'])
  })
})

describe('QA log', () => {
  test('appends one JSON line per record, file 0600', () => {
    const d = join(dir, 'qa1'); mkdirSync(d)
    const q = new QaLog({ dir: d, days: 30, audioDays: 7 })
    q.write('session', { reason: 'join' })
    q.write('utterance', { id: 'u1', user_id: 'A' })
    expect(readFileSync(q.file, 'utf8').trim().split('\n').length).toBe(2)
    expect(statSync(q.file).mode & 0o777).toBe(0o600)
  })
  test('prune boundary: a record exactly at the cutoff is kept, one ms older is dropped; audio by mtime', async () => {
    const d = join(dir, 'qa2'); mkdirSync(d)
    let now = Date.parse('2026-12-01T00:00:00Z')
    const q = new QaLog({ dir: d, days: 30, audioDays: 7, now: () => now })
    const cutoff = now - 30 * 86_400_000
    now = cutoff - 1; q.write('utterance', { id: 'old' })
    now = cutoff; q.write('utterance', { id: 'edge' })
    now = cutoff + 5; q.write('utterance', { id: 'new' })
    now = Date.parse('2026-12-01T00:00:00Z')
    q.saveAudio('a_old', Buffer.from('x')); q.saveAudio('a_new', Buffer.from('y'))
    const old = (now - 8 * 86_400_000) / 1000
    utimesSync(join(q.audioDir, 'a_old.ogg'), old, old)
    expect(await q.prune()).toEqual({ records: 1, audio: 1, reports: 0 })
    expect(q.readAll().map(r => r.id)).toEqual(['edge', 'new'])
    expect(existsSync(join(q.audioDir, 'a_new.ogg'))).toBe(true)
  })
  test('/voice forget removes exactly that user\'s records (by user_id, by utterance id, deliveries) and audio', async () => {
    const d = join(dir, 'qa3'); mkdirSync(d)
    const q = new QaLog({ dir: d, days: 30, audioDays: 7 })
    q.write('utterance', { id: 'a1', user_id: 'A' })
    q.write('transcript', { id: 'a1', text: 'A said this' })
    q.write('outcome', { id: 'a1', outcome: 'delivered' })
    q.write('delivery', { delivery_id: 'v-1', utterance_ids: ['a1'] })
    q.write('optout', { user_id: 'A', duration_ms: 900 })
    q.write('utterance', { id: 'b1', user_id: 'B' })
    q.write('transcript', { id: 'b1', text: 'B said this' })
    q.write('outcome', { id: 'b1', outcome: 'not_addressed' })
    q.write('response', { tool: 'voice_speak', in_reply_to: 'v-1', text: 'bot said' })
    q.saveAudio('a1', Buffer.from('a')); q.saveAudio('b1', Buffer.from('b'))
    expect(await q.forget('A')).toEqual({ records: 5, scrubbed: 0, audio: 1, reports: 0 })
    const left = q.readAll()
    expect(left.map(r => `${r.kind}:${r.id ?? r.tool}`)).toEqual(['utterance:b1', 'transcript:b1', 'outcome:b1', 'response:voice_speak'])
    expect(existsSync(join(q.audioDir, 'b1.ogg'))).toBe(true)
    expect(existsSync(join(q.audioDir, 'a1.ogg'))).toBe(false)
  })
  test('a torn last line (crash mid-write) does not lose the records before it', () => {
    const d = join(dir, 'qa4'); mkdirSync(d)
    const q = new QaLog({ dir: d, days: 30, audioDays: 7 })
    q.write('utterance', { id: 'x' })
    writeFileSync(q.file, readFileSync(q.file, 'utf8') + '{"kind":"outc', { flag: 'w' })
    expect(q.readAll().map(r => r.id)).toEqual(['x'])
  })
})

describe('the bot is taught the TTS delivery format', () => {
  const speak = VOICE_TOOL_DEFS.find(t => t.name === 'voice_speak')!
  for (const [where, text] of [['voice_speak description', speak.description], ['MCP instructions', VOICE_INSTRUCTIONS]] as const) {
    test(where, () => {
      expect(text).toContain('ONE short phrase')
      expect(text).toContain('ANGLE brackets')
      expect(text).toContain('CAPITALISE')
      expect(text).toContain('Never square brackets')
      expect(text).toContain('stage directions')
      expect(text).toMatch(/one or two (spoken )?sentences/)
      // (only the sounds that were heard to work, 2026-12-20: every one it names is a tag the code knows)
      const named = [...text.matchAll(/<([a-z][a-z -]*)>/g)].map(m => m[1]!).filter(t => t !== 'channel')
      for (const t of ['sigh', 'chuckle', 'giggle', 'gasp', 'throat-clearing', 'long pause', 'whispers']) expect(named).toContain(t)
      for (const t of named) expect(TTS_TAGS as readonly string[]).toContain(t)
      for (const t of ['tsk', 'laugh', 'growl']) expect(named).not.toContain(t)
    })
  }
})
