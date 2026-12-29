import { test, expect, describe, afterAll } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { loadVoiceLib, receiveReady } from './adapter'
import { spawnSync } from 'child_process'
import { playArgs, transcode, ttsArgs } from './ffmpeg'

// These use the REAL @discordjs/voice (and so load the native DAVE module) but never open a connection.
const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })

describe('real @discordjs/voice, no network', () => {
  test('loads dynamically, with no NATIVE Opus library installed', async () => {
    const V = await import('@discordjs/voice')
    const report = V.generateDependencyReport()
    expect(report).toContain('@discordjs/opus: not found')
    expect(report).toContain('opusscript: 0.1.1')   // WASM, for level metering only
    expect(report).toMatch(/@snazzah\/davey: 0\.1\.\d+/)
  })

  // A subscriber that only keeps the packets: the real player and mixer, with no connection.
  async function rig() {
    const lib = await loadVoiceLib(), mixer = lib.createMixer() as any
    const packets: Buffer[] = []
    const player = mixer[Object.getOwnPropertySymbols(mixer)[0]!]
    player.behaviors.noSubscriber = 'play'
    const read = player._stepPrepare.bind(player)
    player._stepPrepare = () => { const r = player.state.resource; if (r && !r.kept) { r.kept = true; const rd = r.read.bind(r); r.read = () => { const p = rd(); if (p && p.length > 3) packets.push(p); return p } } ; read() }
    const heard = (hz: number) => {       // how loud one tone is, over the middle of what was sent
      const d = lib.createDecoder()!, all = packets.map(p => d.decode(p)); d.close()
      return all.map(a => { let re = 0, im = 0; for (let i = 0; i < a.length; i++) { const w = 2 * Math.PI * hz * i / 48_000; re += a[i]! * Math.cos(w); im += a[i]! * Math.sin(w) } return 2 * Math.hypot(re, im) / a.length })
    }
    return { mixer, packets, heard, player }
  }
  const ff = process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg'
  const tone = (hz: number, ms: number) => { const n = 24 * ms, b = Buffer.alloc(n * 2); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(6000 * Math.sin(2 * Math.PI * hz * i / 24_000)), i * 2); return b }
  const until = async (f: () => boolean, ms: number) => { for (let t = 0; t < ms && !f(); t += 20) await new Promise(r => setTimeout(r, 20)) }

  test('speech OVER a sound, through the real player and Opus: both tones in the same packets, and the sound outlives the speech', async () => {
    const { mixer, packets, heard } = await rig()
    mixer.sounds.play(transcode(ff, ttsArgs(24000), tone(500, 1600)).stdout)
    await until(() => packets.length > 15, 3000)
    const from = packets.length
    mixer.speech.play(transcode(ff, ttsArgs(24000), tone(1500, 500)).stdout)
    let over = -1
    mixer.speech.onIdle(() => { over = packets.length })
    await until(() => mixer.sounds.status() === 'idle' && over > 0, 4000)
    const song = heard(500), voice = heard(1500)
    const both = voice.filter((v, i) => v > 4000 && song[i]! > 4000).length
    expect(both).toBeGreaterThan(20)                                    // ~25 frames of 20 ms
    expect(voice.slice(0, from - 2).every(v => v < 500)).toBe(true)     // not before it was asked for
    expect(song.slice(over + 3, over + 15).every(v => v > 4000)).toBe(true)
    expect(Math.abs(packets.length - 80)).toBeLessThan(4)               // one stream of 1.6 s, not two
    mixer.close()
  }, 15000)

  test('the mixer is created without a connection, both tracks idle', async () => {
    const m = (await loadVoiceLib()).createMixer()
    expect([m.speech.status(), m.sounds.status()]).toEqual(['idle', 'idle'])
    m.speech.stop(); m.close()
  })

  test('a long sound is read as it plays: 10 minutes of PCM is never held in memory', async () => {
    const { mixer, packets } = await rig()
    const wav = spawnSync(ff, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=600:sample_rate=8000', '-f', 'wav', 'pipe:1'], { maxBuffer: 1 << 25 }).stdout
    const tc = transcode(ff, playArgs(), wav)
    let bytes = 0
    const on = tc.stdout.on.bind(tc.stdout)
    ;(tc.stdout as any).on = (ev: string, cb: (d: Buffer) => void) => on(ev, ev === 'data' ? (d: Buffer) => { bytes += d.length; cb(d) } : cb)
    mixer.sounds.play(tc.stdout)
    await until(() => packets.length > 60, 4000)
    expect(packets.length).toBeGreaterThan(60)
    expect(bytes).toBeLessThan(2_000_000)                               // of 115 MB
    mixer.sounds.stop(); tc.kill(); mixer.close()
  }, 15000)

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

  test('a streamed answer survives a 400 ms delivery gap', async () => {
    const { PassThrough } = await import('stream')
    const { mixer } = await rig()
    const pcm = new PassThrough()
    const tc = transcode(ff, ttsArgs(24000), pcm)
    const res = mixer.speech.play(tc.stdout)
    let idle = false
    mixer.speech.onIdle(() => { idle = true })
    pcm.write(tone(400, 1000))
    await new Promise(r => setTimeout(r, 1400))
    pcm.write(tone(400, 2000))
    pcm.end()
    await until(() => idle, 6000)
    tc.kill(); mixer.close()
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
    expect(rt.toolDefs.map(t => t.name)).toEqual(['voice_join', 'voice_leave', 'voice_status', 'voice_speak', 'voice_play', 'voice_adjust', 'voice_stop', 'voice_ignore'])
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
