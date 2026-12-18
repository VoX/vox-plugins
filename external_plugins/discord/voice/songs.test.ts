/** Song-ended events and rejoining after a deliberate restart (VoX, 2026-12-18). */
import { test, expect, describe, afterAll } from 'bun:test'
import { readFileSync, rmSync, writeFileSync } from 'fs'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { makeHarness, flush, A, VC, GUILD, type Harness } from './fakes.test-helper'

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
async function joined(env: Record<string, string> = {}): Promise<Harness> {
  const x = makeHarness(env); dirs.push(x.dir)
  x.discord.present = [A]
  await x.rt.callTool('voice_join', { channel_id: VC })
  for (const n of ['one.wav', 'two.wav']) spawnSync(x.config.ffmpegPath, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-y', join(x.config.mediaRoots[0]!, n)])
  return x
}
const song = (x: Harness, n: string) => join(x.config.mediaRoots[0]!, n)
const start = async (x: Harness, playedMs: number, p = x.lib.sounds) => { for (let i = 0; i < 20 && p.status() !== 'buffering'; i++) await new Promise(r => setTimeout(r, 5)); p.startPlaying(); p.played = playedMs }
const end = async (x: Harness, p = x.lib.sounds) => { p.stop(); await flush() }
const songs = (x: Harness) => x.discord.notifications.filter(n => /^song_/.test(n.meta.voice_event ?? '')).map(n => n.content)

describe('song events', () => {
  test('a song that ends by itself: its name, how long it ran, who is here', async () => {
    const x = await joined()
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') })
    await start(x, 187_000); await end(x)
    expect(songs(x)).toEqual(['[voice event: song_ended] one.wav finished (3:07); nothing else queued; here now: alice'])
  })
  test('with another song queued, only the last one is reported', async () => {
    const x = await joined()
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') })
    await x.rt.callTool('voice_play', { path: song(x, 'two.wav') })
    await start(x, 60_000); await end(x)
    expect(songs(x)).toEqual([])
    await start(x, 61_000); await end(x)
    expect(songs(x).length).toBe(1)
    expect(songs(x)[0]).toContain('two.wav finished (1:01)')
  })
  test('stopped, interrupted by a new one, or cut by leaving: not reported', async () => {
    const x = await joined()
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') }); await start(x, 5000)
    await x.rt.callTool('voice_stop', {}); await flush()
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') }); await start(x, 5000)
    await x.rt.callTool('voice_play', { path: song(x, 'two.wav'), interrupt: true }); await flush()
    await start(x, 5000)
    await x.rt.callTool('voice_leave', {}); await flush()
    expect(songs(x)).toEqual([])
  })
  test('a file that cannot play is reported as failed, even with more queued', async () => {
    const x = await joined()
    writeFileSync(song(x, 'bad.mp3'), 'not audio')
    await x.rt.callTool('voice_play', { path: song(x, 'bad.mp3') })
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') })
    await start(x, 0); await end(x)
    expect(songs(x)).toEqual(['[voice event: song_failed] bad.mp3 did not play; 1 more queued'])
  })
  test('an empty room, a dunked channel and a spoken answer raise nothing', async () => {
    const x = await joined()
    await x.rt.callTool('voice_speak', { text: 'hello' }); await start(x, 1000, x.lib.player); await end(x, x.lib.player)
    x.discord.present = []
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') }); await start(x, 5000); await end(x)
    x.discord.present = [A]; x.discord.dunkEntry = { until: null, allow_mentions: true }
    await x.rt.callTool('voice_play', { path: song(x, 'one.wav') }); await start(x, 5000); await end(x)
    expect(songs(x)).toEqual([])
  })
})

describe('rejoining after a restart', () => {
  const marker = (x: Harness) => JSON.parse(readFileSync(join(x.dir, 'state', 'voice.json'), 'utf8'))
  async function afterRejoin(connectedMs: number): Promise<any> {
    const x = await joined()
    const f = join(x.dir, 'state', 'voice.json')
    writeFileSync(f, JSON.stringify({ ...marker(x), rejoin_attempted_at: x.clock.t }))
    await x.clock.advance(connectedMs)
    await x.rt.shutdown()
    return marker(x)
  }
  test('a clean exit after 2 minutes connected clears the cooldown and keeps the channel to rejoin', async () => {
    const m = await afterRejoin(3 * 60_000)
    expect(m.rejoin_attempted_at).toBeNull()
    expect(m.connections[GUILD].channel_id).toBe(VC)
  })
  test('restarting faster than that keeps the cooldown (a restart loop must not rejoin every time)', async () => {
    expect((await afterRejoin(60_000)).rejoin_attempted_at).toBeGreaterThan(0)
  })
})
