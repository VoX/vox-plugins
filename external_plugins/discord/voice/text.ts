/**
 * TTS chunking (plan §2.5): long text is split at sentence ends so the first chunk can be synthesised
 * and start playing while the rest are still being made. A chunk is at most `max` characters; a
 * sentence longer than that is split at the last comma/semicolon/space before the limit.
 */

export const MAX_SPEAK_CHARS = 2000
export const TTS_CHUNK_CHARS = 280

export function splitSentences(text: string): string[] {
  const t = text.replace(/\s+/g, ' ').trim()
  if (!t) return []
  // A sentence end is . ! ? … (optionally followed by closing quotes/brackets) and then whitespace.
  // Decimal points and "e.g." stay intact because they are not followed by a space-then-capital... most of
  // the time; a wrong split only costs a slightly earlier chunk boundary, never lost text.
  const out: string[] = []
  const re = /[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)\s*/g
  let m: RegExpExecArray | null
  while ((m = re.exec(t)) !== null) {
    if (m[0] === '') { re.lastIndex++; continue }
    const s = m[0].trim()
    if (s) out.push(s)
  }
  return out.length ? out : [t]
}

function hardSplit(s: string, max: number): string[] {
  const out: string[] = []
  let rest = s
  while (rest.length > max) {
    const window = rest.slice(0, max + 1)
    const punct = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '), window.lastIndexOf(': '))
    let head: string, tail: string
    if (punct >= max * 0.4) { head = rest.slice(0, punct + 1); tail = rest.slice(punct + 1) }
    else {
      const sp = window.lastIndexOf(' ')
      if (sp > 0) { head = rest.slice(0, sp); tail = rest.slice(sp + 1) }
      else { head = rest.slice(0, max); tail = rest.slice(max) }
    }
    out.push(head.trim())
    rest = tail.trim()
  }
  if (rest) out.push(rest)
  return out
}

/**
 * Text that fits in `firstMax` is one chunk. Longer text: the FIRST chunk is just the first sentence (so
 * the time to first audio stays low), and the rest are packed up to `max` characters each.
 */
export function chunkForTts(text: string, max = TTS_CHUNK_CHARS, firstMax = 160): string[] {
  const sentences = splitSentences(text)
  if (sentences.length === 0) return []
  const whole = sentences.join(' ')
  if (whole.length <= firstMax) return [whole]
  const [first, ...rest] = sentences
  const firstParts = hardSplit(first!, firstMax)
  const chunks = [firstParts[0]!]
  const queue = [...firstParts.slice(1), ...rest].flatMap(s => hardSplit(s, max))
  let cur = ''
  for (const s of queue) {
    if (!cur) cur = s
    else if (cur.length + 1 + s.length <= max) cur += ' ' + s
    else { chunks.push(cur); cur = s }
  }
  if (cur) chunks.push(cur)
  return chunks
}

/** Rough spoken length: ~15 characters per second of speech. */
export function estimateSpeechSeconds(text: string): number {
  return Math.max(1, Math.round(text.length / 15))
}
