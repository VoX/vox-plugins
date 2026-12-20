/**
 * The bot's word list for the transcriber (config vocabFile): one entry a line, # starts a comment, blank lines skipped. Read when it is
 * first wanted and again when the file changes, so a word can be taught without a restart. No file is no list. A file that cannot
 * be read keeps the last list that could, and says so once per change.
 *
 * A name may say whose it is, by a Discord user id at the end of its line ("Fungal Stalker @409669317299535903"): it is left out once that
 * person has opted out, whether or not the bot has seen them since it started.
 */
import { readFileSync, statSync } from 'fs'
import { vocabularyTerm, MAX_VOCABULARY } from './gemini'
import { normalizeSpeech } from './names'

export type Word = { word: string; who: string | null }
const MAX_BYTES = 256 * 1024
const cache = new Map<string, { stamp: string; words: Word[]; said: string }>()

export function parseVocabulary(text: string): Word[] {
  const out = new Map<string, Word>()
  for (const l of text.split(/\r?\n/)) {
    const m = /^(.*?)(?:\s+@(\d{17,20}))?$/.exec(l.replace(/(^|\s)#.*$/, '').trim())!
    const word = vocabularyTerm(m[1]!)
    if (word !== null && !out.has(word.toLowerCase()) && out.size < MAX_VOCABULARY) out.set(word.toLowerCase(), { word, who: m[2] ?? null })
  }
  return [...out.values()]
}

/** The words, without the names of those who opted out: by the id on the line, or by being (the start of) a name known to be theirs ("barron" for barronn85). */
export function wordsFor(words: readonly Word[], optedOut: (id: string) => boolean, theirNames: readonly string[]): string[] {
  const bare = (n: string) => normalizeSpeech(n).replace(/[^\p{L}]/gu, '')
  const gone = theirNames.map(bare).filter(n => n.length >= 3)
  const theirs = (w: string) => { const b = bare(w); return gone.some(n => b === n || (Math.min(b.length, n.length) >= 4 && (n.startsWith(b) || b.startsWith(n)))) }
  return words.filter(w => !(w.who !== null && optedOut(w.who)) && !theirs(w.word)).map(w => w.word)
}

/** `expected`: the file was asked for by name, so its absence is reported too. */
export function readVocabulary(file: string | null | undefined, onError: (msg: string) => void = () => {}, expected = false): Word[] {
  if (!file) return []
  const had = cache.get(file) ?? { stamp: '', words: [], said: '' }
  try {
    const st = statSync(file)
    const stamp = `${st.mtimeMs}:${st.size}`
    if (had.stamp === stamp) return had.words
    if (!st.isFile() || st.size > MAX_BYTES) throw new Error(st.isFile() ? `over ${MAX_BYTES} bytes` : 'not a file')
    const words = parseVocabulary(readFileSync(file, 'utf8'))
    cache.set(file, { stamp, words, said: '' })
    return words
  } catch (e) {
    // Only a read that WORKED is remembered by its stamp: permissions mended, or a passing EMFILE, change neither the time nor the
    // size. The complaint is made once, until it reads again or fails in another way.
    const gone = (e as NodeJS.ErrnoException)?.code === 'ENOENT', words = gone ? [] : had.words, msg = (e as Error).message
    if (had.said !== msg && (!gone || expected)) onError(`${file}: ${msg}`)
    cache.set(file, { stamp: '', words, said: msg })
    return words
  }
}
