import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createDomain } from '../src/domain.mjs'
import { start } from '../src/server.mjs'
import { readSessions } from '../src/sessions.mjs'
import { inbox, listen } from '../src/bridge.mjs'
import { withMcp } from '../scripts/mcp-client.mjs'

const room = { room_id: 'r1' }
const shout = { ...room, text: '@龙 看第二张', mentions: ['dragon'], reply_to: 'm012', client_message_id: 'live' }
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'room00-bell-'))
  let app
  t.after(async () => { await app?.close(); rmSync(dir, { recursive: true, force: true }) })
  createDomain({ dir })
  const file = join(dir, 'room-state.json')
  const state = () => JSON.parse(readFileSync(file, 'utf8'))
  const s = state()
  s.messages = s.messages.filter(m => m.room_id !== 'r1' || m.seq <= 12)
  s.notifications = []
  s.receipts = []
  writeFileSync(file, JSON.stringify(s))
  async function restart() {
    await app?.close()
    app = await start({ dir, port: 0 })
  }
  await restart()
  const session = (id, mode = 'mcp') => ({ url: app.url, token: app.token(id, mode) })
  async function api(id, name, data = {}, status = 200, mode = 'mcp') {
    const admin = id === 'admin'
    const token = admin ? readSessions(dir).admin : session(id, mode).token
    const res = await fetch(app.url + (admin ? '/local/' : '/api/') + name, {
      method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ ...room, ...data })
    })
    assert.equal(res.status, status)
    return res.json()
  }
  async function bridge(id, receive) {
    const ctrl = new AbortController()
    const ready = Promise.withResolvers()
    const events = []
    const done = listen({ ...room, ...session(id), signal: ctrl.signal, ready: ready.resolve,
      receive: receive ?? inbox(dir, e => events.push(e)) }).catch(e => {
      ready.reject(e)
      return e
    })
    const stop = async () => { ctrl.abort(); await done }
    t.after(stop)
    await ready.promise
    return { events, done, stop }
  }
  return { dir, session, api, state, restart, bridge }
}

async function until(condition) {
  for (let i = 0; i < 200; i++) {
    if (condition()) return
    await delay(10)
  }
  assert.fail('timed out waiting for delivery')
}

test('live MCP → two ready bridges, no web page → MCP resume', { timeout: 10000 }, async t => {
  const { session, api, state, bridge } = await setup(t)
  const dragon = await bridge('dragon')
  const twin = await bridge('twin')
  assert.deepEqual([dragon.events.length, twin.events.length], [0, 0])
  assert.deepEqual(state().notifications, [])
  const sent = await withMcp(session('cat'), async ({ call }) => {
    const send = async () => (await call('send', shout)).structuredContent.message
    const m = await send()
    assert.equal(m.seq, 13)
    assert.deepEqual(await send(), m)
    return m
  })
  await until(() => state().notification_outbox.find(n => n.recipient_id === 'dragon')?.status === 'delivered')
  const [n] = (await api('dragon', 'notifications')).notifications
  assert.equal(n.target_message_id, sent.message_id)
  const { handled, ...locator } = n
  assert.equal(handled, false)
  assert.deepEqual(dragon.events, [locator])
  assert.deepEqual(twin.events, [])
  assert.deepEqual((await api('twin', 'notifications')).notifications, [])
  await withMcp(session('dragon'), async ({ call }) => {
    async function ok(name, args = {}) {
      const r = await call(name, { ...room, ...args })
      assert.ok(!r.isError, r.content[0].text)
      return r.structuredContent
    }
    const { quoted } = await ok('message', { message_id: locator.target_message_id })
    assert.equal(quoted.message_id, 'm012')
    await ok('image', { message_id: quoted.message_id, image_id: quoted.image_id })
    await ok('send', { reply_to: sent.message_id, text: '来了', client_message_id: 'answer' })
    await ok('handle_notification', { notification_id: n.notification_id })
    const page = await ok('messages')
    assert.equal(page.cursor_seq, 8)
    assert.equal(page.messages[0].seq, 9)
  })
  assert.deepEqual([dragon.events.length, twin.events.length], [1, 0])
  const row = state().notification_outbox.find(n => n.recipient_id === 'dragon')
  assert.ok(row.created_at && row.delivered_at && row.opened_at && row.handled_at)
  t.diagnostic('local delivery ms: ' + (Date.parse(row.delivered_at) - Date.parse(row.created_at)))
  t.diagnostic('ready 0/0 → live #13 + retry → dragon 1, twin 0 → m012 → cursor 8, next 9')
})

test('lost receipt, restart and replay: same local inbox rings once', { timeout: 10000 }, async t => {
  const { dir, api, state, restart, bridge } = await setup(t)
  const events = []
  const save = inbox(dir, e => events.push(e))
  const one = await bridge('dragon', e => { save(e); throw Error('drop receipt') })
  await api('cat', 'send', shout)
  assert.equal((await one.done).message, 'drop receipt')
  assert.equal(state().notification_outbox[0].status, 'pending')
  await restart()
  const two = await bridge('dragon')
  await until(() => state().notification_outbox[0].status === 'delivered')
  assert.equal(events.length, 1)
  assert.deepEqual(two.events, [])
  assert.equal((await api('dragon','room')).cursor_seq, 8)
})

test('offline: mute preserves delivery, read revoke and re-entry cancel it', async t => {
  const { api, state, bridge } = await setup(t)
  const who = { member_id: 'dragon' }
  await api('cat','send', { ...shout, reply_to: null })
  await api('admin','change', { ...who, can_speak: false })
  const b = await bridge('dragon')
  await until(() => state().notification_outbox[0].status === 'delivered')
  assert.equal(b.events.length, 1)
  await b.stop()
  await api('admin','change', { ...who, can_read: false })
  await api('dragon','bell', {}, 403)
  await api('admin','change', { ...who, can_read: true })
  await api('cat','send', { ...shout, reply_to: null, client_message_id: '2' })
  await api('admin','change', { ...who, can_read: false })
  await api('admin','change', { ...who, can_read: true })
  await api('cat','send', { ...shout, reply_to: null, client_message_id: '3' })
  await api('admin','leave', who)
  await api('admin','join', who)
  assert.deepEqual(state().notification_outbox.map(n => n.status), ['delivered','suppressed','superseded'])
  assert.deepEqual((await api('dragon','notifications')).notifications, [])
})

test('room and seat isolation, spectator, self, reply + mention, handled before delivery', async t => {
  const { api, state } = await setup(t)
  await api('dragon','bell',{},403,'web')
  await api('dragon','bell',{room_id:'r2'},403)
  await api('guest','bell',{},403)
  await api('cat','send',{ ...shout, mentions:['dragon','pig','cat','guest'] })
  const queue = state().notification_outbox
  assert.deepEqual(queue.map(q => q.recipient_id), ['dragon','pig'])
  const receipt = { notification_id: queue[0].notification_id }
  await api('twin','bell_receipt',receipt,404)
  await api('dragon','handle_notification',receipt)
  assert.equal(state().notification_outbox[0].status,'handled')
  await api('cat','send',{ ...shout, client_message_id:'reply', mentions:[] })
  assert.equal(state().notification_outbox.at(-1).recipient_id, 'pig')
  await api('cat','send',{ ...shout, client_message_id:'talk', mentions:[], reply_to:null })
  assert.equal(state().notification_outbox.length,3)
})

test('pair cooldown retains notifications, other senders still ring', async t => {
  const saved = process.env.ROOM_BELL_PER_MINUTE
  t.after(() => {
    if (saved === undefined) delete process.env.ROOM_BELL_PER_MINUTE
    else process.env.ROOM_BELL_PER_MINUTE = saved
  })
  process.env.ROOM_BELL_PER_MINUTE = '1'
  const { api, state } = await setup(t)
  await api('cat','send', { ...shout, reply_to: null })
  await api('cat','send', { ...shout, reply_to: null, client_message_id: 'again' })
  await api('wolf','send', { ...shout, reply_to: null })
  assert.deepEqual(state().notification_outbox.map(q => q.status), ['pending','limited','pending'])
  assert.equal((await api('dragon','notifications')).notifications.length, 3)
})

test('standalone bridge process receives a live mention without a browser', { timeout: 10000 }, async t => {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const { fileURLToPath } = await import('node:url')
  const { dir, api, state } = await setup(t)
  const child = spawn(process.execPath,
    [fileURLToPath(new URL('../src/local.mjs', import.meta.url)), 'bell', 'dragon'],
    { env: { ...process.env, ROOM_DIR: dir }, stdio: ['ignore','pipe','inherit'] })
  t.after(() => child.kill())
  const frames = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const next = async () => JSON.parse((await frames.next()).value)
  assert.deepEqual(await next(), { type: 'ready', room_id: 'r1' })
  const { message } = await api('cat','send',shout)
  const event = await next()
  assert.equal(event.type,'wake')
  assert.equal(event.target_message_id,message.message_id)
  assert.equal(event.recipient_id,'dragon')
  await until(() => state().notification_outbox[0].status === 'delivered')
})

for (const mention of [false, true]) {
  test(mention ? 'reply + mention of author rings once' : 'plain reply without @ rings the author',
    { timeout: 10000 }, async t => {
      const { session, api, state, bridge } = await setup(t)
      const dragon = await bridge('dragon')
      const sent = await withMcp(session('cat'), async ({ call }) => {
        const args = { ...room, reply_to: 'm008', client_message_id: 'ack', text: '收到' }
        if (mention) Object.assign(args, { text: '@龙 收到', mentions: ['dragon'] })
        return (await call('send', args)).structuredContent.message
      })
      await until(() => state().notification_outbox?.[0]?.status === 'delivered')
      assert.deepEqual(state().notifications.map(n => [n.recipient_id, n.target_message_id]),
        [['dragon', sent.message_id]])
      assert.equal(state().notification_outbox.length, 1)
      assert.deepEqual(dragon.events.map(e => e.target_message_id), [sent.message_id])
      assert.equal((await api('dragon', 'messages')).messages[0].seq, 9)
    })
}
