import { test, expect, describe, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadVoiceLib, receiveReady } from './adapter'
import { transcode, ttsArgs } from './ffmpeg'

// These use the REAL @discordjs/voice (and so load the native DAVE module) but never open a connection.
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

describe('real @discordjs/voice, no network', () => {
  test('loads dynamically; Ogg Opus from our ffmpeg demuxes into Opus packets with no NATIVE Opus library installed', async () => {
    const V = await import('@discordjs/voice')
    const report = V.generateDependencyReport()
    expect(report).toContain('@discordjs/opus: not found')
    expect(report).toContain('opusscript: 0.1.1')   // WASM, for level metering only
    expect(report).toMatch(/@snazzah\/davey: 0\.1\.\d+/)
    const pcm = Buffer.alloc(24000 * 2)   // 1 s
    for (let i = 0; i < 24000; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 8) * 6000), i * 2)
    const tc = transcode(process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg', ttsArgs(24000), pcm)
    const res = V.createAudioResource(tc.stdout, { inputType: V.StreamType.OggOpus })
    const packets: Buffer[] = []
    for await (const p of res.playStream) packets.push(p as Buffer)
    await tc.done
    // ~50 frames of 20 ms for 1 s (libopus may add one for its pre-skip).
    expect(packets.length).toBeGreaterThanOrEqual(50)
    expect(packets.length).toBeLessThanOrEqual(52)
    expect(packets.every(p => p.length > 0 && p.length < 1276)).toBe(true)
  })

  test('the wrapped player is created without a connection and starts idle', async () => {
    const lib = await loadVoiceLib()
    const p = lib.createPlayer()
    expect(p.status()).toBe('idle')
    p.stop()
  })

  test('waitForStatus ignores error events (entersState rejects on them) and times out cleanly', async () => {
    const { EventEmitter } = await import('events')
    const { waitForStatus } = await import('./adapter')
    const t: any = new EventEmitter(); t.state = { status: 'signalling' }; t.on('error', () => {})   // the session always listens for errors
    const p = waitForStatus(t, ['ready'], 2000)
    setTimeout(() => t.emit('error', new Error('transient udp error')), 20)
    setTimeout(() => { t.state = { status: 'ready' }; t.emit('stateChange', { status: 'signalling' }, { status: 'ready' }) }, 60)
    expect(await p).toBe(true)
    const t2: any = new EventEmitter(); t2.state = { status: 'signalling' }; t2.on('error', () => {})
    expect(await waitForStatus(t2, ['ready'], 50)).toBe(false)
  })

  test('a streamed answer survives a 400 ms delivery gap (the default 5 missed frames cut it short)', async () => {
    const { PassThrough } = await import('stream')
    const lib = await loadVoiceLib()
    const player = lib.createPlayer() as any
    // No connection: let the player play to nobody, as the library allows with NoSubscriberBehavior.Play.
    player[Object.getOwnPropertySymbols(player)[0]!].behaviors.noSubscriber = 'play'
    const tone = (ms: number) => { const n = 24 * ms; const b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin(i / 9)), i * 2); return b }
    const pcm = new PassThrough()
    const tc = transcode(process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg', ttsArgs(24000), pcm)
    const res = player.play(tc.stdout)
    pcm.write(tone(1000))
    await new Promise(r => setTimeout(r, 1400))
    pcm.write(tone(2000))
    pcm.end()
    let idle = false
    player.onIdle(() => { idle = true })
    for (let i = 0; i < 100 && !idle; i++) await new Promise(r => setTimeout(r, 100))
    tc.kill()
    expect(res.playbackMs()).toBeGreaterThan(2800)
  }, 15000)

  test('receiveReady: only connection ready + networking ready/resuming + (no DAVE, protocol 0, or session ready)', () => {
    const st = (status: string, code?: number, dave?: unknown) => ({ state: { status, networking: { state: { code, dave } } } })
    expect(receiveReady(st('signalling'))).toBe(false)
    expect(receiveReady(st('ready', 3))).toBe(false)                                         // UDP handshaking
    expect(receiveReady(st('ready', 4))).toBe(true)                                          // no DAVE session
    expect(receiveReady(st('ready', 4, { protocolVersion: 1, session: { ready: false } }))).toBe(false)
    expect(receiveReady(st('ready', 5, { protocolVersion: 1, session: { ready: true } }))).toBe(true)
    expect(receiveReady(st('ready', 4, { protocolVersion: 0, session: { ready: false } }))).toBe(true)
  })

  test('createVoiceRuntime wires the real library to a fake client without connecting anywhere', async () => {
    const { createVoiceRuntime } = await import('./index')
    const dir = mkdtempSync(join(tmpdir(), 'voice-idx-')); dirs.push(dir)
    const client: any = { user: { id: '1', username: 'tinyclaw', globalName: null }, guilds: { cache: new Map() }, users: { cache: new Map() }, channels: { fetch: async () => null } }
    const rt = await createVoiceRuntime({
      client, hooks: {} as any, env: { DISCORD_VOICE: '1', DISCORD_VOICE_QA_DIR: join(dir, 'qa') },
      claudeHome: join(dir, '.claude'), stateDir: join(dir, 'state'), presenceFile: null, pluginDir: join(import.meta.dir, '..'), log: () => {},
    })
    expect(rt.toolDefs.map(t => t.name)).toEqual(['voice_join', 'voice_leave', 'voice_status', 'voice_speak', 'voice_play', 'voice_stop'])
    expect(rt.status()).toContain('not in any voice channel')
    await expect(rt.callTool('voice_join', { channel_id: '123456789012345678' })).rejects.toThrow('not found')
  })
})

describe('server.ts: with DISCORD_VOICE off, voice is never loaded', () => {
  const src = readFileSync(join(import.meta.dir, '..', 'server.ts'), 'utf8')
  test('no static import of the voice module or the voice library', () => {
    const staticImports = src.split('\n').filter(l => /^\s*import\s/.test(l) && !/^\s*import\s+type\s/.test(l))
    expect(staticImports.filter(l => /from\s+'[^']*voice[^']*'/i.test(l))).toEqual([])
    expect(src).not.toContain("from '@discordjs/voice'")
  })
  test('the only runtime import of it is inside the DISCORD_VOICE gate', () => {
    const dyn = [...src.matchAll(/await import\('\.\/voice\/index'\)/g)]
    expect(dyn.length).toBe(1)
    const at = dyn[0]!.index!
    const gate = src.lastIndexOf("if (VOICE_ENABLED) {", at)
    expect(gate).toBeGreaterThan(0)
    expect(src.slice(gate, at).split('\n').length).toBeLessThan(5)
    expect(src).toContain("const VOICE_ENABLED = process.env.DISCORD_VOICE === '1'")
  })
  test('intent, tools, instructions and slash commands are all conditional', () => {
    expect(src).toContain('...(VOICE_ENABLED ? [GatewayIntentBits.GuildVoiceStates] : [])')
    expect(src).toContain('...(voice ? voice.toolDefs : [])')
    // Gated on the RUNTIME having started, not merely on the module loading.
    expect(src).toContain("...(voice && voiceMod ? ['', voiceMod.VOICE_INSTRUCTIONS] : [])")
    expect(src.indexOf('voice = await voiceMod.createVoiceRuntime(')).toBeLessThan(src.indexOf('const mcp = new Server('))
    expect(src).toMatch(/const SLASH_COMMANDS = voice && voiceMod\n\s+\? \[[\s\S]*?\]\n\s+: BASE_SLASH_COMMANDS/)
  })
})
