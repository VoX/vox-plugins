/** Getting back in after a dropped connection (2026-12-18: two silent drops in an empty channel, 21 and 30 min in). */
import { test, expect, describe, afterAll } from 'bun:test'
import { EventEmitter } from 'events'
import { rmSync } from 'fs'
import { dropDetail } from './adapter'
import { RECONNECT_DELAYS, REJOIN_PROVEN_MS } from './runtime'
import { makeHarness, flush, A, B, VC, GUILD, type Harness } from './fakes.test-helper'

const dirs: string[] = []
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }) })
async function joined(present: string[] = []): Promise<Harness> {
  const x = makeHarness({ DISCORD_VOICE_ALONE_MINUTES: '0', DISCORD_VOICE_IDLE_MINUTES: '0' }); dirs.push(x.dir)
  x.discord.present = present
  await x.rt.callTool('voice_join', { channel_id: VC })
  return x
}
const events = (x: Harness) => x.discord.notifications.map(n => n.meta.voice_event).filter(Boolean)
const drop = async (x: Harness) => { x.lib.conn.setStatus('disconnected'); await flush() }
const held = REJOIN_PROVEN_MS + 1_000

describe('a dropped connection', () => {
  test('is mended by itself: back in after the first wait, no event, no second notice in an empty channel', async () => {
    const x = await joined()
    expect(x.discord.posts.length).toBe(1)
    await x.clock.advance(held); await drop(x)
    expect(x.rt.sessions.size).toBe(0)
    expect(x.rt.status()).toContain(`the connection to <#${VC}> dropped; trying to get back in`)
    await x.clock.advance(RECONNECT_DELAYS[0]! - 1)
    expect(x.lib.conns.length).toBe(1)
    await x.clock.advance(1)
    expect(x.lib.conns.length).toBe(2)
    expect(x.rt.sessions.get(GUILD)?.listening).toBe(true)
    expect(x.discord.posts.length).toBe(1)
    expect(events(x)).toEqual([])
    expect(x.rt.status()).not.toContain('trying to get back in')
  })

  test('someone already told is not told again; someone who is not told yet is, before anything is captured', async () => {
    const x = await joined([A])
    await x.clock.advance(held); await drop(x); await x.clock.advance(RECONNECT_DELAYS[0]!)
    expect(x.discord.posts.length).toBe(1)
    x.discord.present = [A, B]
    await x.clock.advance(held); await drop(x); await x.clock.advance(RECONNECT_DELAYS[0]!)
    expect(x.discord.posts.length).toBe(2)
    expect(x.discord.posts[1]!.mentions).toContain(B)
  })

  test('after a quiet mend, a first-time speaker is not subscribed until their notice is up', async () => {
    const x = await joined()
    await x.clock.advance(held); await drop(x); await x.clock.advance(RECONNECT_DELAYS[0]!)
    x.discord.present = [B]
    x.lib.conn.packet(B)
    expect(x.lib.conn.subscribeCalls).toEqual([])
    await flush()
    expect(x.discord.posts.length).toBe(2)
  })

  test('within 2 minutes of joining it may be a moderator: stay out and say so, with the reason', async () => {
    const x = await joined()
    await x.clock.advance(REJOIN_PROVEN_MS - 1_000)
    x.lib.conn.drop('close 4014 (websocket_close)'); await flush()
    await x.clock.advance(10 * 60_000)
    expect(x.lib.conns.length).toBe(1)
    const left = x.discord.notifications.filter(n => n.meta.voice_event === 'left')
    expect(left.length).toBe(1)
    expect(left[0]!.content).toContain('close 4014 (websocket_close)')
    expect(left[0]!.content).toContain('staying out')
  })

  test('put out again right after a mend: stays out', async () => {
    const x = await joined()
    await x.clock.advance(held); await drop(x); await x.clock.advance(RECONNECT_DELAYS[0]!)
    expect(x.lib.conns.length).toBe(2)
    await x.clock.advance(20_000); await drop(x); await x.clock.advance(10 * 60_000)
    expect(x.lib.conns.length).toBe(2)
    expect(events(x)).toEqual(['left'])
  })

  test('every try failing is one event, at the end', async () => {
    const x = await joined()
    await x.clock.advance(held)
    x.lib.readyOnJoin = false
    await drop(x); await x.clock.advance(15 * 60_000)
    expect(events(x)).toEqual(['left'])
    expect(x.discord.notifications.at(-1)!.content).toContain(`${RECONNECT_DELAYS.length} tries to get back in failed`)
    expect(x.rt.status()).not.toContain('trying to get back in')
  })

  test('a later try can succeed', async () => {
    const x = await joined()
    await x.clock.advance(held)
    x.lib.readyOnJoin = false
    await drop(x); await x.clock.advance(RECONNECT_DELAYS[0]! + 25_000)
    x.lib.readyOnJoin = true
    await x.clock.advance(5 * 60_000)
    expect(x.rt.sessions.size).toBe(1)
    expect(events(x)).toEqual([])
  })

  test('voice_leave, a shutdown, or an explicit join while mending ends it', async () => {
    const x = await joined()
    await x.clock.advance(held); await drop(x)
    expect(await x.rt.callTool('voice_leave', {})).toContain('stopped trying')
    await x.clock.advance(10 * 60_000)
    expect(x.lib.conns.length).toBe(1)

    const y = await joined()
    await y.clock.advance(held); await drop(y); await y.rt.shutdown(); await y.clock.advance(10 * 60_000)
    expect(y.lib.conns.length).toBe(1)

    const z = await joined()
    await z.clock.advance(held); await drop(z)
    await z.rt.callTool('voice_join', { channel_id: VC })
    await z.clock.advance(10 * 60_000)
    expect(z.lib.conns.length).toBe(2)
    expect(z.rt.sessions.size).toBe(1)
  })

  test('join by hand while mending, then leave: the old mend does not bring it back', async () => {
    const x = await joined()
    await x.clock.advance(held); await drop(x)
    await x.rt.callTool('voice_join', { channel_id: VC })
    await x.rt.callTool('voice_leave', {})
    await x.clock.advance(10 * 60_000)
    expect(x.lib.conns.length).toBe(2)
    expect(x.rt.sessions.size).toBe(0)
  })

  test('leaving on purpose never comes back', async () => {
    const x = await joined()
    await x.clock.advance(held)
    await x.rt.callTool('voice_leave', {})
    await x.clock.advance(10 * 60_000)
    expect(x.lib.conns.length).toBe(1)
  })

  test('the log says why it dropped', async () => {
    const x = await joined()
    await x.clock.advance(held)
    x.lib.conn.drop('endpoint_removed'); await flush()
    expect(x.kinds('session').some(r => r.reason === 'conn:ready>disconnected' && r.detail === 'endpoint_removed')).toBe(true)
  })
})

describe('the reason', () => {
  test('dropDetail', () => {
    expect(dropDetail({ reason: 0, closeCode: 4014 }, 4014)).toBe('close 4014 (websocket_close)')
    expect(dropDetail({ reason: 2 }, null)).toBe('endpoint_removed')
    expect(dropDetail({}, 1006)).toBe('close 1006')
    expect(dropDetail({}, null)).toBeUndefined()
  })
  test('a prepended close listener runs before the handler that changes the state', () => {
    const n = new EventEmitter(); const order: string[] = []
    n.on('close', () => order.push('library')); n.prependListener('close', () => order.push('ours')); n.emit('close', 4006)
    expect(order).toEqual(['ours', 'library'])
  })
})
