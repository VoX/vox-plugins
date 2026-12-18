/**
 * Synthetic message ids for voice deliveries (plan §2.4): `v-<channel>-<boot>-<seq>`.
 *
 * `boot` is random per process, so an id never repeats after a restart. These ids name an utterance, not
 * a Discord message, so every tool that would hand a message id to Discord must not: `reply` (and the
 * other sends with a reply_to) record the link for QA and send WITHOUT a reference; tools that act ON a
 * message (react, edit, pin, delete, download, fetch reactions, thread-from-message) refuse with a clear error.
 */

import { randomBytes } from 'crypto'

export const VOICE_ID_PREFIX = 'v-'

export function isVoiceMessageId(id: unknown): id is string {
  return typeof id === 'string' && id.startsWith(VOICE_ID_PREFIX)
}

export class VoiceIdAllocator {
  readonly boot: string
  private seq = 0
  constructor(boot?: string) {
    this.boot = boot ?? randomBytes(3).toString('hex')
  }
  next(channelId: string): string {
    return `${VOICE_ID_PREFIX}${channelId}-${this.boot}-${++this.seq}`
  }
}

/** The channel a synthetic id belongs to, or null. */
export function voiceIdChannel(id: string): string | null {
  const m = /^v-(\d+)-[0-9a-f]+-\d+$/.exec(id)
  return m ? m[1]! : null
}

/**
 * Which tools carry a message id, and what each does with a `v-` one. 'strip' = the id is only a reply
 * reference: record it, send without it. 'refuse' = the tool acts on that message, which does not exist.
 */
export const MESSAGE_ID_ARGS: Record<string, { args: string[]; mode: 'strip' | 'refuse' }> = {
  reply: { args: ['reply_to'], mode: 'strip' },
  send_embed: { args: ['reply_to'], mode: 'strip' },
  send_voice_message: { args: ['reply_to'], mode: 'strip' },
  react: { args: ['message_id'], mode: 'refuse' },
  edit_message: { args: ['message_id'], mode: 'refuse' },
  edit_embed: { args: ['message_id'], mode: 'refuse' },
  download_attachment: { args: ['message_id'], mode: 'refuse' },
  pin_message: { args: ['message_id'], mode: 'refuse' },
  fetch_reactions: { args: ['message_id'], mode: 'refuse' },
  delete_message: { args: ['message_id'], mode: 'refuse' },
  bulk_delete: { args: ['message_ids'], mode: 'refuse' },
  create_thread: { args: ['message_id'], mode: 'refuse' },
}

export type VoiceIdDecision =
  | { action: 'pass' }
  | { action: 'refuse'; error: string }
  | { action: 'strip'; arg: string; voiceId: string }

/** Decide what a tool call does with a `v-` id in any of its message-id arguments. */
export function voiceIdDecision(tool: string, args: Record<string, unknown>): VoiceIdDecision {
  const spec = MESSAGE_ID_ARGS[tool]
  if (!spec) return { action: 'pass' }
  for (const a of spec.args) {
    const v = args[a]
    const hits = Array.isArray(v) ? v.filter(isVoiceMessageId) : isVoiceMessageId(v) ? [v] : []
    if (hits.length === 0) continue
    if (spec.mode === 'strip' && !Array.isArray(v)) return { action: 'strip', arg: a, voiceId: hits[0]! }
    return {
      action: 'refuse',
      error: `${hits[0]} is a voice utterance, not a Discord message — ${tool} cannot act on it. ` +
        'Answer it with voice_speak (in_reply_to) or reply into the channel; reactions, edits, pins and deletes need a real message id.',
    }
  }
  return { action: 'pass' }
}
