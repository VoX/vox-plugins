import { test, expect, describe, beforeAll, afterAll } from 'bun:test'
import { chmodSync, createReadStream, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { spawnSync } from 'child_process'
import { playArgs, ttsArgs, clampVolume, transcode, MAX_PLAY_SECONDS } from './ffmpeg'
import { loadVoiceConfig } from './config'

const FFMPEG = process.env.DISCORD_VOICE_FFMPEG ?? 'ffmpeg'
let dir = ''
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'voice-ffmpeg-')) })
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

async function collect(r: NodeJS.ReadableStream): Promise<Buffer> {
  const parts: Buffer[] = []
  for await (const c of r as AsyncIterable<Buffer>) parts.push(Buffer.from(c))
  return Buffer.concat(parts)
}

describe('ffmpeg arguments', () => {
  test('play: stdin only, protocol whitelist BEFORE the input, first audio stream only, length cap', () => {
    const a = playArgs()
    const wl = a.indexOf('-protocol_whitelist')
    expect(a[wl + 1]).toBe('pipe')
    expect(wl).toBeLessThan(a.indexOf('-i'))
    expect(a[a.indexOf('-i') + 1]).toBe('pipe:0')
    expect(a.filter(x => x === '-i').length).toBe(1)
    expect(a[a.indexOf('-map') + 1]).toBe('0:a:0')
    expect(a[a.indexOf('-t') + 1]).toBe(String(MAX_PLAY_SECONDS))
    expect(a.at(-1)).toBe('pipe:1')
    expect(a.slice(a.indexOf('-c:a'))).toEqual(['-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-flush_packets', '1', '-f', 's16le', 'pipe:1'])   // what the mixer takes
  })
  test('tts: raw s16le mono at the given rate, from stdin', () => {
    const a = ttsArgs(24000)
    expect(a.slice(a.indexOf('-f'), a.indexOf('-i'))).toEqual(['-f', 's16le', '-ar', '24000', '-ac', '1'])
    expect(a.slice(a.indexOf('-analyzeduration'), a.indexOf('-analyzeduration') + 4)).toEqual(['-analyzeduration', '0', '-probesize', '32'])
    expect(() => ttsArgs(12.5)).toThrow()
  })
  test('volume is a clamped NUMBER, so it cannot smuggle a filter graph', () => {
    expect(clampVolume(undefined)).toBe(1)
    expect(clampVolume(5)).toBe(2)
    expect(clampVolume(-1)).toBe(0)
    expect(() => clampVolume('1,aevalsrc=0' as unknown)).toThrow()
    expect(() => clampVolume(NaN)).toThrow()
  })
  test('transcode refuses an invocation that is not stdin-only with a whitelist', () => {
    expect(() => transcode(FFMPEG, ['-i', 'pipe:0', 'pipe:1'], Buffer.alloc(0))).toThrow('not stdin-only')
    expect(() => transcode(FFMPEG, ['-i', '/etc/passwd', '-protocol_whitelist', 'pipe', 'pipe:1'], Buffer.alloc(0))).toThrow()
  })
})

describe('ffmpeg for real (local, no network)', () => {
  test('TTS PCM becomes 48 kHz stereo PCM, the same length', async () => {
    const rate = 24000
    const pcm = Buffer.alloc(rate * 2)  // 1 s
    for (let i = 0; i < rate; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 8000), i * 2)
    const t = transcode(FFMPEG, ttsArgs(rate), pcm)
    const out = await collect(t.stdout)
    await t.done
    expect(Math.abs(out.length / 4 / 48_000 - 1)).toBeLessThan(0.01)
    let diff = 0, peak = 0
    for (let i = 0; i + 3 < out.length; i += 4) { diff = Math.max(diff, Math.abs(out.readInt16LE(i) - out.readInt16LE(i + 2))); peak = Math.max(peak, out.readInt16LE(i)) }
    expect(diff).toBeLessThan(4)                              // left = right
    expect(peak / 8000).toBeCloseTo(0.71, 1)                  // ffmpeg's mono to stereo is 3 dB down, as it always was
  })

  test('the TTS volume halves the level; DISCORD_VOICE_TTS_VOLUME sets it, 0-2, 1 by default', async () => {
    const rate = 24000, pcm = Buffer.alloc(rate * 2)
    for (let i = 0; i < rate; i++) pcm.writeInt16LE(Math.round(Math.sin(i / 10) * 8000), i * 2)
    const peak = async (v: number) => {
      const t = transcode(FFMPEG, ttsArgs(rate, v), pcm)
      const d = await collect(t.stdout); await t.done
      let m = 0; for (let i = d.length >> 2; i + 1 < (d.length * 3) >> 2; i += 2) m = Math.max(m, Math.abs(d.readInt16LE(i & ~1)))
      return m
    }
    const full = await peak(1), half = await peak(0.5)
    expect(half / full).toBeGreaterThan(0.42)
    expect(half / full).toBeLessThan(0.58)
    const vol = (v?: string) => loadVoiceConfig(v === undefined ? {} : { DISCORD_VOICE_TTS_VOLUME: v }, { claudeHome: dir }).ttsVolume
    expect([vol(), vol('0.5'), vol('9'), vol('-1'), vol('loud')]).toEqual([1, 0.5, 2, 0, 1])
  })

  test('the TTS speed shortens what is said and keeps its pitch; DISCORD_VOICE_TTS_SPEED sets it, 0.5-2, 1 by default', async () => {
    const rate = 24000, pcm = Buffer.alloc(rate * 4)   // 2 s of 440 Hz
    for (let i = 0; i < rate * 2; i++) pcm.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / rate) * 8000), i * 2)
    const run = async (v: number) => {
      const t = transcode(FFMPEG, ttsArgs(rate, 1, v), pcm)
      const out = await collect(t.stdout); await t.done
      const d = spawnSync(FFMPEG, ['-v', 'error', '-f', 's16le', '-ar', '48000', '-ac', '2', '-i', 'pipe:0', '-f', 's16le', '-ar', '24000', '-ac', '1', 'pipe:1'], { input: out, maxBuffer: 1 << 26 }).stdout
      let up = 0; for (let i = 12000; i < 24000; i++) if (d.readInt16LE(i * 2 - 2) < 0 && d.readInt16LE(i * 2) >= 0) up++
      return { s: d.length / 2 / 24000, hz: up * 2 }
    }
    const a = await run(1), b = await run(1.25)
    expect(a.s / b.s).toBeGreaterThan(1.2)
    expect(a.s / b.s).toBeLessThan(1.3)
    expect(Math.abs(b.hz - 440)).toBeLessThan(12)
    expect(ttsArgs(rate).join(' ')).not.toContain('atempo')
    const sp = (v?: string) => loadVoiceConfig(v === undefined ? {} : { DISCORD_VOICE_TTS_SPEED: v }, { claudeHome: dir }).ttsSpeed
    expect([sp(), sp('1.25'), sp('9'), sp('0'), sp('fast')]).toEqual([1, 1.25, 2, 0.5, 1])
  })

  test('a piped file plays', async () => {
    const wav = join(dir, 'tone.wav')
    spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-y', wav])
    const ok = transcode(FFMPEG, playArgs(), readFileSync(wav))
    expect((await collect(ok.stdout)).length).toBeGreaterThan(100)
    await ok.done
  })

  test('a piped input that makes a demuxer open another URL is refused BY OUR WHITELIST', async () => {
    // An SDP description makes the demuxer open rtp:// sockets of the input's choosing. HONEST LIMIT:
    // ffmpeg 7.0.2 already restricts nested opens from a pipe to "crypto,data" on its own (and refuses
    // HLS/concat from a pipe for other reasons), so on THIS build the outcome is the same without our
    // flag. What this asserts is that our flag is the whitelist in force — the refusal names 'pipe', not
    // ffmpeg's default — so the guard still holds on a build whose defaults are looser.
    const sdp = Buffer.from('v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=x\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 47123 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n')
    // The format whitelist would refuse an SDP before any protocol is opened; drop it here so this test still
    // isolates the PROTOCOL whitelist (a format added to the list later must not reopen nested URLs).
    const pa = playArgs()
    const fi = pa.indexOf('-format_whitelist')
    const args = [...pa.slice(0, fi), ...pa.slice(fi + 2)].map(x => (x === 'error' ? 'info' : x))  // keep the protocol message in stderr
    const r = spawnSync(FFMPEG, args, { input: sdp, encoding: 'utf8', timeout: 10_000 })
    expect(r.stdout.length).toBe(0)
    expect(r.stderr).toContain("Protocol 'rtp' not on whitelist 'pipe'")
  })

  test('STREAMED TTS: PCM fed in real time comes out within ~1 s, not at end of input', async () => {
    const { PassThrough } = await import('stream')
    const input = new PassThrough()
    const t = transcode(FFMPEG, ttsArgs(24000), input)
    const t0 = Date.now()
    let firstAudioAt = -1
    t.stdout.on('data', () => { if (firstAudioAt < 0) firstAudioAt = Date.now() - t0 })
    const chunk = Buffer.alloc(24000 * 2 / 10)   // 100 ms of PCM
    for (let i = 0; i < 25 && firstAudioAt < 0; i++) { input.write(chunk); await new Promise(r => setTimeout(r, 100)) }
    input.end()
    await t.done
    expect(firstAudioAt).toBeGreaterThan(0)
    expect(firstAudioAt).toBeLessThan(1000)
  })

  test('an input that was already DESTROYED (died while queued) still ends ffmpeg promptly — no wedge', async () => {
    const { PassThrough } = await import('stream')
    const dead = new PassThrough(); dead.on('error', () => {})
    dead.write(Buffer.alloc(100)); dead.destroy(new Error('socket timeout while queued'))
    await new Promise(r => setTimeout(r, 20))
    const t = transcode(FFMPEG, playArgs(), dead)
    t.stdout.resume()
    const r = await Promise.race([t.done.then(() => 'ended', () => 'ended (error)'), new Promise(res => setTimeout(() => res('STILL RUNNING'), 4000))])
    expect(r).not.toBe('STILL RUNNING')
    t.kill()
  })

  test('made ready early: nothing is lost, however long nobody reads it', async () => {
    for (const sec of [0.2, 0.8, 1.5]) {
      const wav = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', `sine=duration=${sec}`, '-f', 'wav', 'pipe:1'], { maxBuffer: 1 << 24 }).stdout
      const t = transcode(FFMPEG, playArgs(), wav)
      await new Promise(r => setTimeout(r, 400))
      expect((await collect(t.stdout)).length).toBe(Math.round(sec * 48_000) * 4)
    }
  })

  test('kill() ends a process whose stdin is still open, quickly, and done RESOLVES (our kill is not an error)', async () => {
    const { PassThrough } = await import('stream')
    const feed = new PassThrough()
    const t = transcode(FFMPEG, ttsArgs(24000), feed)
    t.stdout.resume()
    const iv = setInterval(() => feed.write(Buffer.alloc(4800)), 100)
    await new Promise(r => setTimeout(r, 400))
    const t0 = Date.now()
    t.kill()
    const r = await Promise.race([t.done.then(() => 'resolved', e => `rejected: ${(e as Error).message}`), new Promise(res => setTimeout(() => res('STILL RUNNING'), 5000))])
    clearInterval(iv)
    expect(r).toBe('resolved')
    expect(Date.now() - t0).toBeLessThan(3500)
  })

  test('format/codec whitelists: common audio plays; anything else is refused before it is parsed', () => {
    const mp3 = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=1', '-c:a', 'libmp3lame', '-f', 'mp3', 'pipe:1'], { maxBuffer: 1 << 24 }).stdout
    expect(spawnSync(FFMPEG, playArgs(), { input: mp3, maxBuffer: 1 << 24 }).stdout.length).toBeGreaterThan(1000)
    const sdp = Buffer.from('v=0\r\no=- 0 0 IN IP4 127.0.0.1\r\ns=x\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 47123 RTP/AVP 0\r\n')
    const r = spawnSync(FFMPEG, playArgs(), { input: sdp, encoding: 'utf8' })
    expect(r.stdout.length).toBe(0)
    expect(r.stderr).toContain("Format not on whitelist")
  })

  test('an M4A with its index at the END plays from a seekable fd (from a pipe it produces nothing)', async () => {
    const m4a = join(dir, 'moov-at-end.m4a')
    spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=20', '-c:a', 'aac', '-b:a', '128k', '-y', m4a])
    const piped = transcode(FFMPEG, playArgs(), readFileSync(m4a))
    const pipedOut = await collect(piped.stdout)
    await piped.done.catch(() => {})
    expect(pipedOut.length).toBeLessThan(1000)                  // the control: the bug as it was
    const viaFd = transcode(FFMPEG, playArgs('fd'), { fd: openSync(m4a, 'r') })
    const out = await collect(viaFd.stdout)
    await viaFd.done
    expect(out.length).toBeGreaterThan(100_000)
    // ...and the fd form is held to its own whitelist: fd input under a pipe whitelist is refused.
    expect(() => transcode(FFMPEG, playArgs(), { fd: openSync(m4a, 'r') })).toThrow('not stdin-only')
  })

  test('a piped SOURCE is destroyed when ffmpeg is killed or exits first (no leaked file descriptor)', async () => {
    const wav = join(dir, 'long.wav')
    spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=30', '-y', wav])
    const a = createReadStream(wav, { highWaterMark: 1024 })
    const t1 = transcode(FFMPEG, playArgs(), a)
    t1.stdout.resume()
    await new Promise(r => setTimeout(r, 200))
    t1.kill()
    await t1.done
    expect(a.destroyed).toBe(true)
    const b = createReadStream(wav, { highWaterMark: 1024 })
    const capped = playArgs().map((x, i, arr) => (arr[i - 1] === '-t' ? '0.2' : x))
    const t2 = transcode(FFMPEG, capped, b)
    t2.stdout.resume()
    await t2.done
    await new Promise(r => setTimeout(r, 50))
    expect(b.destroyed).toBe(true)
  })

  test('ffmpeg runs with a minimal environment: the bot\'s variables do not reach it', async () => {
    const fake = join(dir, 'fake-ffmpeg.sh')
    const dump = join(dir, 'env.txt')
    writeFileSync(fake, `#!/bin/sh\nenv > '${dump}'\nexit 0\n`)
    chmodSync(fake, 0o700)
    process.env.VOICE_TEST_SHOULD_NOT_LEAK = 'leaked'
    try {
      const t = transcode(fake, playArgs(), Buffer.alloc(0))
      t.stdout.resume()
      await t.done
    } finally { delete process.env.VOICE_TEST_SHOULD_NOT_LEAK }
    expect(existsSync(dump)).toBe(true)
    const env = readFileSync(dump, 'utf8')
    expect(env).not.toContain('VOICE_TEST_SHOULD_NOT_LEAK')
    expect(env).toContain('PATH=')
  })

  test('the -t cap holds on a pipe: a long input is cut at MAX_PLAY_SECONDS', () => {
    // Checked on the argument list the real transcode uses, run on a 2 s cap variant so the test is quick.
    const args = playArgs().map((x, i, a) => (a[i - 1] === '-t' ? '2' : x))
    const long = spawnSync(FFMPEG, ['-v', 'error', '-f', 'lavfi', '-i', 'sine=duration=5', '-f', 'wav', 'pipe:1'], { maxBuffer: 10 * 1024 * 1024 })
    const r = spawnSync(FFMPEG, args, { input: long.stdout, maxBuffer: 10 * 1024 * 1024 })
    expect(r.status).toBe(0)
    expect(r.stdout.length / 4 / 48_000).toBeCloseTo(2, 1)
  })
})
