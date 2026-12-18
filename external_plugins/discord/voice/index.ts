/**
 * Entry point server.ts loads with `await import('./voice/index.ts')` — and only when DISCORD_VOICE=1.
 * Importing this module does not load @discordjs/voice; createVoiceRuntime does (adapter.loadVoiceLib).
 */

import { readFileSync } from 'fs'
import { join } from 'path'
import type { Client } from 'discord.js'
import { loadVoiceConfig } from './config'
import { loadVoiceLib, makeDiscordSide, type ServerHooks } from './adapter'
import { VoiceRuntime } from './runtime'
import type { FetchLike } from './gemini'

export { VOICE_INSTRUCTIONS, VOICE_SLASH_COMMAND, ACCESS_VOICE_OPTION } from './tools'
export { voiceIdDecision } from './ids'
export type { VoiceRuntime } from './runtime'
export type { ServerHooks } from './adapter'

export async function createVoiceRuntime(o: {
  client: Client
  hooks: ServerHooks
  env: Record<string, string | undefined>
  claudeHome: string
  /** voice.json's dir. Default: the QA dir (outside every git work tree). */
  stateDir?: string
  presenceFile: string | null
  pluginDir: string
  log(msg: string): void
}): Promise<VoiceRuntime> {
  const config = loadVoiceConfig(o.env, { claudeHome: o.claudeHome })
  let pluginVersion = 'unknown'
  try { pluginVersion = String(JSON.parse(readFileSync(join(o.pluginDir, '.claude-plugin', 'plugin.json'), 'utf8')).version ?? 'unknown') } catch {}
  const lib = await loadVoiceLib()
  return new VoiceRuntime({
    config,
    lib,
    discord: makeDiscordSide(o.client, o.hooks),
    fetch: fetch as unknown as FetchLike,
    stateDir: o.stateDir,
    presenceFile: o.presenceFile,
    pluginVersion,
    log: o.log,
  })
}
