import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadVoiceConfig } from './config'
import { parseVocabulary as parse, readVocabulary as readWords, wordsFor } from './vocabulary'

const parseVocabulary = (t: string) => parse(t).map(w => w.word), readVocabulary = (...a: Parameters<typeof readWords>) => readWords(...a).map(w => w.word)

let dir = ''
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'voice-vocab-')) })
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

describe('the settings', () => {
  const c = (env: Record<string, string> = {}) => loadVoiceConfig(env, { claudeHome: '/srv/bot/.claude', home: '/home/me' })
  test('the list lies beside .claude unless one is named; ~ is the home directory; only a named one is missed', () => {
    expect([c().vocabFile, c().vocabFileSet]).toEqual(['/srv/bot/voice-vocabulary.txt', false])
    const n = c({ DISCORD_VOICE_VOCAB_FILE: '~/words.txt' }); expect([n.vocabFile, n.vocabFileSet]).toEqual(['/home/me/words.txt', true])
  })
  test('the second transcriber: Flash-Lite, another, or none', () => {
    expect(c().sttFallbackModel).toBe('gemini-3.5-flash-lite'); expect(c({ DISCORD_VOICE_STT_FALLBACK: ' x ' }).sttFallbackModel).toBe('x'); expect(c({ DISCORD_VOICE_STT_FALLBACK: '' }).sttFallbackModel).toBeNull()
  })
})

describe('the word list file', () => {
  test('a line an entry; comments and blanks skipped, but a # inside a word is the word', () => {
    expect(parseVocabulary('# people\nceluhark\r\n\n  Fungal Stalker   # barron\nC#\n#nothing\nrebase\ncelUHARK\n')).toEqual(['celuhark', 'Fungal Stalker', 'C#', 'rebase'])
  })
  test('whose name it is: an id at the end of the line, not part of the word; only a whole id', () => {
    expect(parse('Fungal Stalker @409669317299535903\nkiki @123\nme@home\nsam\t@198910357601910795 # she\n@409669317299535903')).toEqual([{ word: 'Fungal Stalker', who: '409669317299535903' }, { word: 'kiki 123', who: null }, { word: 'me home', who: null }, { word: 'sam', who: '198910357601910795' }, { word: '409669317299535903', who: null }])
  })
  test('someone who opted out is left out: by the id, seen or not since the start; or by a nickname that begins their username; nobody else is', () => {
    const list = parse('Fungal Stalker @409669317299535903\nbarron\nbarnacle\nstrawberry cow\nbar\nkaiju\ncelUhark')
    expect(wordsFor(list, () => false, [])).toEqual(['Fungal Stalker', 'barron', 'barnacle', 'strawberry cow', 'bar', 'kaiju', 'celUhark'])
    expect(wordsFor(list, id => id === '409669317299535903', [])).toEqual(['barron', 'barnacle', 'strawberry cow', 'bar', 'kaiju', 'celUhark'])
    expect(wordsFor(list, () => false, ['barronn85', 'strawberry_cow9814', 'celuhark'])).toEqual(['Fungal Stalker', 'barnacle', 'bar', 'kaiju'])
  })
  test('read once, and again when it changes; gone or not set is an empty list', () => {
    const f = join(dir, 'a.txt'); const errors: string[] = []; const read = () => readVocabulary(f, m => errors.push(m))
    expect(read()).toEqual([])
    writeFileSync(f, 'kaiju\n'); expect(read()).toEqual(['kaiju']); expect(readWords(f)).toBe(readWords(f))
    writeFileSync(f, 'kaiju\nwyrm\n'); utimesSync(f, new Date(), new Date(Date.now() + 5000)); expect(read()).toEqual(['kaiju', 'wyrm'])
    rmSync(f); expect(read()).toEqual([]); expect(readVocabulary(null)).toEqual([]); expect(errors).toEqual([])
  })
  test('a spelling mended to one as long is read again, though the size is the same', () => {
    const f = join(dir, 'c.txt'); writeFileSync(f, 'kaijo\n'); expect(readVocabulary(f)).toEqual(['kaijo'])
    writeFileSync(f, 'kaiju\n'); utimesSync(f, new Date(), new Date(Date.now() + 3000)); expect(readVocabulary(f)).toEqual(['kaiju'])
  })
  test('permissions mended bring it back, though neither its time nor its size has changed', () => {
    if (process.getuid?.() === 0) return
    const f = join(dir, 'd.txt'); const errors: string[] = []; const read = () => readVocabulary(f, m => errors.push(m))
    writeFileSync(f, 'kaiju\n'); const at = new Date(1_700_000_000_000); utimesSync(f, at, at); chmodSync(f, 0); expect(read()).toEqual([]); expect(read()).toEqual([]); expect(errors.length).toBe(1)
    chmodSync(f, 0o600); expect(read()).toEqual(['kaiju'])
    expect(statSync(f).mtimeMs).toBe(at.getTime())   // (the very same file, by its time and size)
  })
  test('a file that was asked for by name and is not there is worth a word, once; the default one is not', () => {
    const errors: string[] = []; for (let k = 0; k < 3; k++) { readVocabulary(join(dir, 'nope.txt'), m => errors.push(m), true); readVocabulary(join(dir, 'nope2.txt'), m => errors.push(m)) }
    expect(errors.length).toBe(1); expect(errors[0]).toContain('nope.txt')
  })
  test('one that cannot be read keeps the last that could, and says so once, not at every sentence', () => {
    const f = join(dir, 'b.txt'); const errors: string[] = []; const read = () => readVocabulary(f, m => errors.push(m))
    writeFileSync(f, 'kaiju\n'); read()
    writeFileSync(f, 'x'.repeat(300 * 1024)); for (let k = 0; k < 3; k++) expect(read()).toEqual(['kaiju'])
    expect(errors.length).toBe(1); expect(errors[0]).toContain('over')
    rmSync(f); mkdirSync(f); read(); read(); expect(errors.length).toBe(2)
  })
})
