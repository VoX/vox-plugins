#!/usr/bin/env bun
/**
 * Voice QA report (plan §2.10). Reads the QA log, writes a timeline + totals + nine flags. No network.
 *
 *   bun tools/voice-qa-report.ts --since 24h [--bot <name>] [--channel <id>] [--redact] [--flagged|--addressed]
 *                                [--tz America/New_York] [--out <file>] [--dir <qa dir>] [--owner <id>] [--stdout]
 *   bun tools/voice-qa-report.ts --prune [--bot <name>|--dir <qa dir>] [--days 30] [--audio-days 7]
 *
 * --prune   apply retention NOW and exit: records and saved reports older than --days (default
 *           $DISCORD_VOICE_QA_DAYS, else 30), audio older than --audio-days (default $DISCORD_VOICE_QA_AUDIO_DAYS,
 *           else 7). Needs no DISCORD_VOICE: run it from a timer when voice is off, or before deleting the dir.
 *
 * --since   24h / 7d / 90m, or an ISO time (default 24h)
 * --dir     the QA dir (default $DISCORD_VOICE_QA_DIR, else ~/.local/state/claude-voice/<bot>)
 * --bot     the bot whose QA dir to read (default $BOT_SESSION_NAME — which is only set under systemd, so from a
 *           shell pass --bot or --dir). A missing log is an error that names the dir, never an empty report.
 * --flagged / --addressed   only flagged lines / only speech addressed to the bot and its answers
 * --tz      time zone for the timeline (default UTC)
 * --out     where to write (default <qa dir>/reports/voice-qa-<stamp>.txt). Refused inside a git work tree.
 * --redact  unaddressed speech from anyone but the owner shows as a length + hash. ALWAYS use this when the
 *           bot runs the report: it keeps strangers' words out of Claude and out of chat.
 * --stdout  print instead of writing a file; only allowed together with --redact.
 * --owner   whose lines are labelled and never redacted (default $DISCORD_OWNER_ID)
 */

import { chmodSync, mkdirSync, writeFileSync } from 'fs'
import { homedir } from 'os'
import { dirname, join, resolve } from 'path'
import { existsSync } from 'fs'
import { readQaRecords, readOrCreateSalt, QaLog, QA_FILE } from '../voice/qa'
import { buildReport, computeFlags } from '../voice/report'
import { gitWorkTreeOf } from '../voice/config'

const argv = process.argv.slice(2)
const flag = (n: string) => argv.includes(`--${n}`)
const opt = (n: string) => { const i = argv.indexOf(`--${n}`); return i >= 0 && i + 1 < argv.length ? argv[i + 1] : undefined }
const die = (m: string): never => { process.stderr.write(`voice-qa-report: ${m}\n`); process.exit(2) }

export function parseSince(v: string, now: number): number {
  const m = /^(\d+)\s*([mhd])$/.exec(v.trim())
  if (m) return now - Number(m[1]) * ({ m: 60_000, h: 3_600_000, d: 86_400_000 } as Record<string, number>)[m[2]!]!
  const t = Date.parse(v)
  if (Number.isFinite(t)) return t
  throw new Error(`bad --since ${JSON.stringify(v)} (use 24h, 7d, 90m or an ISO time)`)
}

if (import.meta.main) {
  const now = Date.now()
  let since: number
  try { since = parseSince(opt('since') ?? '24h', now) } catch (e) { die((e as Error).message) }
  const bot = (opt('bot') ?? process.env.BOT_SESSION_NAME ?? 'default').replace(/[^A-Za-z0-9_-]/g, '_')
  const dir = resolve(opt('dir') ?? (opt('bot') ? undefined : process.env.DISCORD_VOICE_QA_DIR) ?? join(homedir(), '.local', 'state', 'claude-voice', bot))
  const redact = flag('redact')
  if (flag('stdout') && !redact) die('--stdout is only allowed with --redact (the unredacted report stays in a file for the owner)')
  if (flag('flagged') && flag('addressed')) die('--flagged and --addressed are separate views; pick one')
  const file = join(dir, QA_FILE)
  if (!existsSync(file)) die(`no QA log at ${file} — wrong bot or dir? (pass --bot <name> or --dir <path>; BOT_SESSION_NAME is only set under systemd)`)
  if (flag('prune')) {
    const int = (v: string | undefined, d: number, lo: number, hi: number) => { const n = Number(v); return v !== undefined && Number.isInteger(n) && n >= lo && n <= hi ? n : d }
    const days = int(opt('days') ?? process.env.DISCORD_VOICE_QA_DAYS, 30, 1, 365)
    const audioDays = int(opt('audio-days') ?? process.env.DISCORD_VOICE_QA_AUDIO_DAYS, 7, 1, 30)
    const r = await new QaLog({ dir, days, audioDays }).prune()
    process.stdout.write(`pruned ${r.records} record${r.records === 1 ? '' : 's'}, ${r.audio} audio file${r.audio === 1 ? '' : 's'}, ${r.reports} report${r.reports === 1 ? '' : 's'} in ${dir} (kept ${days} days, audio ${audioDays})\n`)
    process.exit(0)
  }
  const tz = opt('tz')
  if (tz) { try { new Intl.DateTimeFormat('en', { timeZone: tz }) } catch { die(`unknown time zone ${JSON.stringify(tz)}`) } }
  const records = readQaRecords(file)
  const o = {
    since: since!, now, channel: opt('channel') ?? null, redact, ownerId: opt('owner') ?? process.env.DISCORD_OWNER_ID ?? null,
    salt: readOrCreateSalt(dir), tz, view: flag('flagged') ? 'flagged' as const : flag('addressed') ? 'addressed' as const : 'all' as const,
  }
  const text = buildReport(records, o)
  const { flags, invariant } = computeFlags(records, o)
  const summary = `${records.length} records read; flags: ${flags.length ? flags.map(f => `[${f.flag}] ${f.name} ×${f.ids.length || 1}`).join(', ') : 'none'}${invariant.length ? `; ${invariant.length} invariant violations` : ''}`
  if (flag('stdout')) {
    process.stdout.write(text)
    process.stderr.write(summary + '\n')
  } else {
    const out = resolve(opt('out') ?? join(dir, 'reports', `voice-qa-${new Date(now).toISOString().replace(/[:.]/g, '-')}${redact ? '-redacted' : ''}.txt`))
    const repo = gitWorkTreeOf(out)
    if (repo) die(`refusing to write the report inside the git work tree ${repo}`)
    mkdirSync(dirname(out), { recursive: true, mode: 0o700 })
    writeFileSync(out, text, { mode: 0o600 })
    chmodSync(out, 0o600)
    process.stdout.write(`${out}\n${summary}\n`)
  }
}
