/**
 * TTS chunking (plan §2.5): long text is split at sentence ends so the first chunk can be synthesised
 * and start playing while the rest are still being made. A chunk is at most `max` characters; a
 * sentence longer than that is split at the last comma/semicolon/space before the limit.
 */

export const MAX_SPEAK_CHARS = 2000
export const TTS_CHUNK_CHARS = 280

// "e.g. the" is not a sentence end. Lower-cased, without the final period.
const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'st', 'jr', 'sr', 'no', 'approx', 'cf', 'fig', 'al'])

/** Index ranges of <tags> — a cut must never fall inside one ("<long pause>" has a space in it). */
function tagSpans(t: string): Array<[number, number]> {
  const out: Array<[number, number]> = []
  for (const m of t.matchAll(/<[^<>]{1,40}>/g)) out.push([m.index!, m.index! + m[0].length])
  return out
}
const inside = (spans: Array<[number, number]>, i: number) => spans.some(([a, b]) => i > a && i < b)

/**
 * Positions (just after the punctuation and any closing quote/bracket) where a sentence ends: . ! ? … that
 * are FOLLOWED BY WHITESPACE and are not a known abbreviation. "72.5", "v1.2.3", "example.com" and "6.30"
 * have no whitespace after the dot, so they never split.
 */
function sentenceEnds(t: string): number[] {
  const out: number[] = []
  for (const m of t.matchAll(/[.!?…]+["'”’)\]]*(?=\s)/g)) {
    const i = m.index!
    if (m[0] === '.') {
      const word = /([A-Za-z.]+)$/.exec(t.slice(Math.max(0, i - 12), i))?.[1]?.toLowerCase()
      if (word && ABBREVIATIONS.has(word)) continue
    }
    out.push(i + m[0].length)
  }
  return out
}

/** The sentences of `text`, each an EXACT substring (trimmed at the cuts only). Nothing is dropped or changed. */
export function splitSentences(text: string): string[] {
  const cuts = [...sentenceEnds(text), text.length]
  const out: string[] = []
  let p = 0
  for (const c of cuts) {
    const piece = text.slice(p, c).trim()
    if (piece) out.push(piece)
    p = c
  }
  return out
}

/**
 * Split text for TTS requests of at most `max` characters. The text is CUT, never rewritten: chunks are exact
 * substrings, trimmed only at the cuts. Cuts prefer the last sentence end that fits, then the last space
 * that is not inside a <tag>, then (a run of max characters with no space) the last position outside a tag.
 * Chunks are packed greedily, so the first one is not a lone short sentence.
 */
export function chunkForTts(text: string, max = TTS_CHUNK_CHARS): string[] {
  const t = text.trim()
  if (!t) return []
  if (t.length <= max) return [t]
  const spans = tagSpans(t)
  const ends = sentenceEnds(t)
  const chunks: string[] = []
  let p = 0
  while (p < t.length) {
    while (p < t.length && /\s/.test(t[p]!)) p++
    if (p >= t.length) break
    if (t.length - p <= max) { chunks.push(t.slice(p).trim()); break }
    const limit = p + max
    let cut = -1
    for (const e of ends) if (e > p && e <= limit) cut = e
    if (cut < 0) {
      for (let i = limit; i > p; i--) if (/\s/.test(t[i]!) && !inside(spans, i)) { cut = i; break }
    }
    if (cut < 0) {
      cut = limit
      while (cut > p + 1 && inside(spans, cut)) cut--
    }
    const piece = t.slice(p, cut).trim()
    if (piece) chunks.push(piece)
    p = cut
  }
  return chunks
}

/** Rough spoken length: ~15 characters per second of speech. */
export function estimateSpeechSeconds(text: string): number {
  return Math.max(1, Math.round(text.length / 15))
}
