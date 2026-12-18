/**
 * FLAG-OFF EQUIVALENCE: with DISCORD_VOICE unset, the bridge must behave exactly as before the voice branch.
 *
 * Runs the REAL server.ts twice — the base commit (6c5ba80) and this tree — each in a network-less user
 * namespace (`unshare -rn`), with a scrubbed environment, a fake HOME and a fake token, and a fresh
 * watchdog stamp so the bridge waits 30 s before it would even try to log in. Over stdin it speaks MCP
 * (initialize, tools/list), then closes stdin. Compared: the tools list, the instructions, stderr, the
 * files created under HOME, and (when strace is available) whether anything voice-related was opened.
 *
 * Skipped, loudly, when unshare is unavailable (without a network namespace this would try to reach Discord).
 */

import { test, expect } from 'bun:test'
import { spawn, spawnSync } from 'child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join, relative } from 'path'

const PLUGIN = join(import.meta.dir, '..')
const REPO = spawnSync('git', ['-C', PLUGIN, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' }).stdout.trim()
const BASE = '6c5ba80'
const canUnshare = spawnSync('unshare', ['-rn', 'true']).status === 0
const haveBase = REPO !== '' && spawnSync('git', ['-C', REPO, 'cat-file', '-e', `${BASE}^{commit}`]).status === 0
const haveStrace = spawnSync('strace', ['-V']).status === 0

function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); out.push(relative(root, p)); if (statSync(p).isDirectory()) walk(p) } }
  walk(root)
  return out.sort()
}

async function runBridge(pluginDir: string, work: string): Promise<{ tools: string[]; toolsJson: string; instructions: string; stderr: string; created: string[]; opened: string[]; accessUnchanged: boolean }> {
  const home = join(work, 'home')
  const state = join(home, '.claude', 'channels', 'discord')
  mkdirSync(state, { recursive: true })
  mkdirSync(join(work, 'tmp'), { recursive: true })
  writeFileSync(join(state, '.watchdog-exit'), `${Date.now()}\n`)
  const accessBefore = JSON.stringify({ dmPolicy: 'allowlist', allowFrom: ['111'], groups: { '222': { requireMention: true, allowFrom: [] } }, pending: {} }, null, 2) + '\n'
  writeFileSync(join(state, 'access.json'), accessBefore)
  const before = new Set(listFiles(home))
  const trace = join(work, 'strace.txt')
  const cmd = haveStrace
    ? ['unshare', '-rn', 'strace', '-f', '-qq', '-e', 'trace=openat,open', '-o', trace, process.execPath, join(pluginDir, 'server.ts')]
    : ['unshare', '-rn', process.execPath, join(pluginDir, 'server.ts')]
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, VOX_PLUGINS_ENABLED: '1', CLAUDE_CONFIG_DIR: join(home, '.claude'),
    DISCORD_BOT_TOKEN: 'fake.fake.fake', TMPDIR: join(work, 'tmp'),
  }
  const p = spawn(cmd[0]!, cmd.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = '', stderr = ''
  p.stdout!.on('data', d => { stdout += d })
  p.stderr!.on('data', d => { stderr += d })
  const send = (o: unknown) => p.stdin!.write(JSON.stringify(o) + '\n')
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'flagoff-test', version: '0' } } })
  await new Promise(r => setTimeout(r, 1500))
  send({ jsonrpc: '2.0', method: 'notifications/initialized' })
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  await new Promise(r => setTimeout(r, 2500))
  p.stdin!.end()
  await new Promise(r => p.on('close', r))
  const msgs = stdout.split('\n').filter(Boolean).map(l => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const init = msgs.find(m => m.id === 1)?.result
  const list = msgs.find(m => m.id === 2)?.result?.tools ?? []
  // Bun's transpiler cache (HOME/.bun) is keyed by each source file's content hash: different by construction.
  const created = listFiles(home).filter(f => !before.has(f) && !f.startsWith('.bun'))
  const opened = haveStrace && existsSync(trace)
    // Our voice module, @discordjs/voice, or the DAVE native module. (discord.js's own src/client/voice/*.js
    // is part of discord.js and loads in the base commit too.)
    ? readFileSync(trace, 'utf8').split('\n').filter(l => /external_plugins\/discord\/voice\/|@discordjs\/voice|davey/.test(l)).map(l => l.slice(0, 200))
    : []
  const accessUnchanged = readFileSync(join(state, 'access.json'), 'utf8') === accessBefore
  return { tools: list.map((t: { name: string }) => t.name), toolsJson: JSON.stringify(list), instructions: String(init?.instructions ?? ''), stderr, created, opened, accessUnchanged }
}

test.skipIf(!canUnshare || !haveBase)('DISCORD_VOICE off: tools, instructions, stderr and files are identical to the base commit; no voice module is opened', async () => {
  const work = mkdtempSync(join(tmpdir(), 'voice-flagoff-'))
  try {
    // The base tree, with this tree's node_modules (the base lockfile is a subset of this one).
    const baseDir = join(work, 'base')
    mkdirSync(baseDir)
    const tar = spawnSync('sh', ['-c', `git -C "${REPO}" archive ${BASE} external_plugins/discord | tar -x -C "${baseDir}"`])
    expect(tar.status).toBe(0)
    const basePlugin = join(baseDir, 'external_plugins', 'discord')
    symlinkSync(join(PLUGIN, 'node_modules'), join(basePlugin, 'node_modules'))
    const [base, head] = await Promise.all([runBridge(basePlugin, join(work, 'run-base')), runBridge(PLUGIN, join(work, 'run-head'))])
    expect(base.tools.length).toBeGreaterThan(20)
    expect(head.tools).toEqual(base.tools)
    expect(head.toolsJson).toBe(base.toolsJson)
    expect(head.tools.some(t => t.startsWith('voice_'))).toBe(false)
    expect(head.instructions).toBe(base.instructions)
    const norm = (e: string) => e.replace(/\d+s ago/g, 'Ns ago').replace(/waiting \d+s/g, 'waiting Ns')
    expect(norm(head.stderr)).toBe(norm(base.stderr))
    expect(head.created).toEqual(base.created)
    if (haveStrace) expect(head.opened).toEqual([])
    expect(head.accessUnchanged).toBe(true)           // an old-format access.json is not rewritten
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}, 30_000)

test.skipIf(canUnshare && haveBase)('flag-off equivalence SKIPPED: needs `unshare -rn` (no network) and the base commit in git history', () => {
  expect(canUnshare && haveBase).toBe(false)
})

test('start command (.mcp.json and npm start): a failed bun install starts on node_modules only if it exists', () => {
  const mcp = JSON.parse(readFileSync(join(PLUGIN, '.mcp.json'), 'utf8')).mcpServers.discord.args[1] as string
  const npm = JSON.parse(readFileSync(join(PLUGIN, 'package.json'), 'utf8')).scripts.start as string
  const work = mkdtempSync(join(tmpdir(), 'voice-start-'))
  try {
    const bin = join(work, 'bin')
    mkdirSync(bin)
    // A fake bun: `install` fails or succeeds per INSTALL_OK; anything else "starts the server".
    writeFileSync(join(bin, 'bun'), '#!/bin/sh\nif [ "$1" = install ]; then [ "$INSTALL_OK" = 1 ]; exit $?; fi\necho "server started: $*"\n')
    spawnSync('chmod', ['+x', join(bin, 'bun')])
    const run = (cmd: string, root: string, installOk: boolean) => spawnSync('sh', ['-c', cmd], {
      cwd: root, encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, CLAUDE_PLUGIN_ROOT: root, INSTALL_OK: installOk ? '1' : '0' },
    })
    for (const cmd of [mcp, npm]) {
      const withMods = join(work, `with-${cmd === mcp ? 'mcp' : 'npm'}`), without = join(work, `without-${cmd === mcp ? 'mcp' : 'npm'}`)
      mkdirSync(join(withMods, 'node_modules'), { recursive: true }); mkdirSync(without)
      const ok = run(cmd, without, true)
      expect(ok.stdout).toContain('server started: server.ts')
      const tolerated = run(cmd, withMods, false)
      expect(tolerated.stdout).toContain('server started: server.ts')
      expect(tolerated.stderr).toContain('bun install failed; starting with existing node_modules')
      const refused = run(cmd, without, false)
      expect(refused.status).toBe(1)
      expect(refused.stdout).not.toContain('server started')
    }
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
