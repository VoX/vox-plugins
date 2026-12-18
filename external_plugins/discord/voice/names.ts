/**
 * Was the bot addressed by name in a transcript? (plan §2.4)
 *
 * Deliberately NOT the top-level `mentionPatterns`: that list is global regexes used by text gating and
 * the dunk mention check, and adding a spoken name there would change who the bot answers in TEXT.
 * Voice has its own literal list, `voice.names`, compared by similarity rather than by regex because a
 * transcriber misspells names ("tiny clause", "tinyclah") in ways no hand-written pattern anticipates.
 */

export const ADDRESSED_THRESHOLD = 0.85
export const NEAR_MISS_THRESHOLD = 0.6

/** Lowercase, strip diacritics and punctuation (apostrophes vanish, everything else is a word break). */
export function normalizeSpeech(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/** Split a username at word boundaries a human would say: camelCase, digits, `_`, `-`, `.` */
export function splitWords(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
}

/**
 * Default names: the bot's username, its display name, and the username split at word boundaries.
 * An all-lowercase name like "tinyclaw" has no boundary to split at, which is why the matcher also
 * compares every window with its spaces removed: "tiny claw" joins to "tinyclaw" whatever the split.
 */
export function defaultVoiceNames(username: string, displayName?: string | null): string[] {
  const out = new Set<string>()
  for (const n of [username, displayName ?? '', splitWords(username), splitWords(displayName ?? '')]) {
    const norm = normalizeSpeech(n)
    if (norm) out.add(norm)
  }
  return [...out]
}

/**
 * Words too common to be a name: a name that is one of these (or a near match of one) would make ordinary
 * chatter "addressed" and deliver everything. Checked after normalising.
 */
const COMMON_WORDS = new Set([
  'okay', 'yeah', 'yes', 'yep', 'nope', 'what', 'that', 'this', 'there', 'here', 'with', 'have', 'your', 'about',
  'would', 'could', 'should', 'thing', 'think', 'right', 'well', 'just', 'like', 'know', 'really', 'sure',
  'hello', 'hey there', 'thanks', 'thank you', 'please', 'sorry', 'maybe', 'good', 'great', 'cool', 'nice',
  'they', 'them', 'then', 'than', 'when', 'where', 'which', 'were', 'will', 'want', 'going', 'gonna', 'come',
  'look', 'make', 'time', 'some', 'game', 'play', 'stop', 'wait', 'bot', 'the bot', 'everyone', 'guys',
])

/**
 * Whether a name is safe to listen for: at least 4 letters/digits once normalised, at most 3 words, and not a
 * common word. Returns the normalised name, or null with no name to use.
 */
export function validVoiceName(name: string): string | null {
  const n = normalizeSpeech(name)
  if (n.replace(/ /g, '').length < 4) return null
  if (n.split(' ').length > 3) return null
  if (COMMON_WORDS.has(n)) return null
  return n
}

/**
 * A person's name as it may go into the transcriber's hint, or null. People choose their own names, so this is
 * untrusted text on its way into a prompt: letters, digits, spaces and _ . - only, 3 to 32 characters, 3 words at most.
 * The spelling is kept (the transcript should read the way chat does).
 */
export function personName(name: string): string | null {
  const n = name.normalize('NFKC').replace(/[^\p{L}\p{N}_. -]+/gu, ' ').trim().replace(/\s+/g, ' ')
  if (n.length < 3 || n.length > 32 || !/\p{L}/u.test(n) || n.split(' ').length > 3) return null
  return COMMON_WORDS.has(normalizeSpeech(n)) ? null : n
}

/** Optimal-string-alignment Damerau-Levenshtein distance (adjacent transpositions cost 1). */
export function damerauLevenshtein(a: string, b: string): number {
  const n = a.length, m = b.length
  if (n === 0) return m
  if (m === 0) return n
  const d: number[][] = []
  for (let i = 0; i <= n; i++) { d.push(new Array<number>(m + 1).fill(0)); d[i]![0] = i }
  for (let j = 0; j <= m; j++) d[0]![j] = j
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let v = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, d[i - 2]![j - 2]! + 1)
      d[i]![j] = v
    }
  }
  return d[n]![m]!
}

export function similarity(a: string, b: string): number {
  const max = Math.max(a.length, b.length)
  if (max === 0) return 1
  return 1 - damerauLevenshtein(a, b) / max
}

export type NameMatch = {
  /** Best similarity over every 1-3 word window and every name. 0 when the transcript is empty. */
  score: number
  /** The name (normalised) that scored best. */
  name: string
  /** The transcript window (normalised) that scored best. */
  window: string
  /** Index of the window's first word, and the transcript's word count (for the false-positive flag). */
  at: number
  words: number
  verdict: 'addressed' | 'near_miss' | 'none'
}

/**
 * Compare every 1-3 word window of the transcript with every name, both as written and with spaces
 * removed (so "tiny claw" meets "tinyclaw"). Only whole words are windowed, so a name buried inside a
 * longer word ("destinyclawing") is one long word that scores low, not a match.
 */
export function matchName(transcript: string, names: readonly string[]): NameMatch {
  const words = normalizeSpeech(transcript).split(' ').filter(Boolean)
  const best: NameMatch = { score: 0, name: '', window: '', at: -1, words: words.length, verdict: 'none' }
  // Only valid names count, whoever built the list: a 2-letter or common-word "name" would match chatter.
  const normNames = names.map(n => validVoiceName(n)).filter((n): n is string => n !== null)
  for (let i = 0; i < words.length; i++) {
    for (let len = 1; len <= 3 && i + len <= words.length; len++) {
      const win = words.slice(i, i + len).join(' ')
      const winJoined = win.replace(/ /g, '')
      for (const name of normNames) {
        const s = Math.max(similarity(win, name), similarity(winJoined, name.replace(/ /g, '')))
        // Ties keep the earliest, shortest window: the first place the name was said.
        if (s > best.score) Object.assign(best, { score: s, name, window: win, at: i })
      }
    }
  }
  best.score = Math.round(best.score * 1000) / 1000
  best.verdict = best.score >= ADDRESSED_THRESHOLD ? 'addressed' : best.score >= NEAR_MISS_THRESHOLD ? 'near_miss' : 'none'
  return best
}
