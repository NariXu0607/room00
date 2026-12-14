import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, existsSync } from 'node:fs'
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
  const session = (id, mode = 'mcp', roomId = 'r1') => ({ url: app.url, token: app.token(id, mode, roomId) })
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

test('换座保留书签，旧铃作废，新回复、点名和组合各响一次', async t => {
  const { api, bridge, restart, state } = await setup(t)
  const who = { member_id: 'dragon' }
  const reply = { client_message_id: 'old', reply_to: 'm008', text: '在吗' }
  const old = await api('cat', 'send', reply)
  await api('admin', 'leave', who)
  await api('cat', 'send', { ...reply, client_message_id: 'away' })
  await api('cat', 'send', { ...shout, reply_to: null }, 403)
  await api('admin', 'join', { ...who, display_name: '青龙' })
  await restart()
  const resume = async () => {
    const page = await api('dragon', 'messages', { limit: 1 })
    assert.deepEqual([page.cursor_seq, page.messages[0].seq], [8, 9])
  }
  await resume()
  const dragon = await bridge('dragon')
  assert.deepEqual(await api('cat', 'send', reply), old)
  assert.deepEqual(state().notification_outbox.map(n => n.status), ['superseded'])
  assert.deepEqual(dragon.events, [])
  for (const [id, quote, mention] of [['reply', true, false], ['mention', false, true], ['both', true, true]]) {
    const input = { client_message_id: id, text: mention ? '@青龙' : '还在吗',
      reply_to: quote ? 'm008' : null, mentions: mention ? ['dragon'] : [] }
    const { message } = await api('cat', 'send', input)
    await api('cat', 'send', input)
    assert.equal(state().notification_outbox.at(-1).target_message_id, message.message_id)
    await until(() => state().notification_outbox.at(-1).status === 'delivered')
    const event = dragon.events.at(-1)
    assert.equal(event.target_message_id, message.message_id)
    await api('dragon', 'handle_notification', { notification_id: event.notification_id })
  }
  assert.equal(dragon.events.length, 3)
  assert.equal((await api('dragon', 'notifications')).notifications.length, 3)
  await resume()
})

test('MCP send_status isolates sender and room, never resends, survives sender re-entry', async t => {
  const { api, session, state, bridge, restart } = await setup(t)
  const cat = { member_id: 'cat' }
  await api('admin', 'join', { ...cat, room_id: 'r2' })
  const dragon = await bridge('dragon')
  const key = { client_message_id: 'keys' }
  const input = { ...key, text: '钥匙挂好了', mentions: ['dragon'] }
  const { message } = await api('cat', 'send', input)
  await until(() => state().notification_outbox[0].status === 'delivered')
  const before = state()
  const status = (id, room_id) => withMcp(session(id, 'mcp', room_id), async ({ call }) => {
    const result = await call('send_status', { room_id, ...key })
    assert.ok(!result.isError)
    return result.structuredContent
  })
  const found = { status: 'sent', message_id: message.message_id, seq: message.seq }
  assert.deepEqual(await status('cat', 'r2'), { status: 'not_found' })
  assert.deepEqual(await status('dragon', 'r1'), { status: 'not_found' })
  assert.deepEqual(await status('cat', 'r1'), found)
  await api('cat', 'send_status', key, 403, 'web')
  await api('cat', 'send_status', { ...key, member_id: 'dragon' }, 400)
  assert.deepEqual(state(), before)
  await api('admin', 'leave', cat)
  await api('admin', 'join', { ...cat, can_speak: false })
  assert.deepEqual(await api('cat', 'send_status', key), found)
  await api('cat', 'send', input, 403)
  await api('admin', 'change', { ...cat, can_read: false })
  await api('cat', 'send_status', key, 403)
  await api('admin', 'change', { ...cat, can_read: true, can_speak: true })
  assert.deepEqual((await api('cat', 'send', input)).message, message)
  await api('cat', 'send', { ...input, text: '不同内容' }, 409)
  assert.equal(dragon.events.length, 1)
  await dragon.stop()
  await restart()
  assert.deepEqual(await status('cat', 'r1'), found)
  for (const k of ['messages', 'notifications', 'notification_outbox', 'receipts'])
    assert.deepEqual(state()[k], before[k])
})

async function consumer(t, dir, roomId = 'r1') {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const { fileURLToPath } = await import('node:url')
  const { once } = await import('node:events')
  const child = spawn(process.execPath,
    [fileURLToPath(new URL('../src/local.mjs', import.meta.url)), 'bell-stdio', 'dragon', roomId],
    { env: { ...process.env, ROOM_DIR: dir }, stdio: ['pipe', 'pipe', 'pipe'] })
  const exit = once(child, 'exit')
  t.after(async () => { child.kill(); await exit })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  async function next() {
    const frame = await lines.next()
    assert.equal(frame.done, false)
    return JSON.parse(frame.value)
  }
  assert.deepEqual(await next(), { type: 'ready', room_id: roomId })
  return { next, exit, kill: () => child.kill('SIGKILL'), close: () => child.stdin.end(),
    ack: id => child.stdin.write(JSON.stringify({ type: 'accepted', notification_id: id }) + '\n') }
}

test('stdio: crash before acceptance, replay, durable dedup and explicit receipt', { timeout: 12000 }, async t => {
  const { dir, api, state, restart, session } = await setup(t)
  const first = await consumer(t, dir)
  await api('cat', 'send', shout)
  const original = await first.next()
  assert.equal(original.type, 'wake')
  assert.equal(state().notification_outbox[0].status, 'pending')
  first.kill()
  await first.exit
  await restart()
  const second = await consumer(t, dir)
  const replay = await second.next()
  assert.deepEqual(replay, original)
  const received = []
  inbox(dir, e => received.push(e))(replay)
  second.close()
  await second.exit
  assert.equal(state().notification_outbox[0].status, 'pending')
  await restart()
  const third = await consumer(t, dir)
  const again = await third.next()
  assert.deepEqual(again, original)
  inbox(dir, e => received.push(e))(again)
  assert.equal(received.length, 1)
  third.ack(again.notification_id)
  await until(() => state().notification_outbox[0].status === 'delivered')
  await withMcp(session('dragon'), async ({ call }) => {
    const result = await call('message', { ...room, message_id: again.target_message_id })
    assert.equal(result.structuredContent.message.text, shout.text)
  })
  assert.equal((await api('dragon', 'room')).cursor_seq, 8)
})

test('stdio: two rooms, wrong receipt cannot release the other room', { timeout: 12000 }, async t => {
  const { dir, api, state } = await setup(t)
  const a = await consumer(t, dir)
  const b = await consumer(t, dir, 'r2')
  const input = { text: '钥匙挂好了', client_message_id: 'one', mentions: ['dragon'] }
  await api('cat', 'send', input)
  await api('admin', 'join', { room_id: 'r2', member_id: 'cat' })
  const s = readSessions(dir)
  const token = s.sessions.find(x => x.member_id === 'cat' && x.room_id === 'r2').mcp
  await withMcp({ url: s.url, token }, async ({ call }) => {
    const result = await call('send', { ...input, room_id: 'r2' })
    assert.ok(!result.isError)
  })
  const left = await a.next()
  const right = await b.next()
  assert.deepEqual([left.room_id, right.room_id], ['r1', 'r2'])
  assert.notEqual(left.notification_id, right.notification_id)
  assert.notEqual(left.target_message_id, right.target_message_id)
  a.ack(right.notification_id)
  b.ack(right.notification_id)
  await until(() => state().notification_outbox[1].status === 'delivered')
  a.close()
  await a.exit
  assert.equal(state().notification_outbox[0].status, 'pending')
  const retry = await consumer(t, dir)
  assert.deepEqual(await retry.next(), left)
  retry.ack(left.notification_id)
  await until(() => state().notification_outbox.every(row => row.status === 'delivered'))
})

test('stdio: revoked during outage, no stale wake on restore, fresh reply still rings', { timeout: 12000 }, async t => {
  const { dir, api, state, restart } = await setup(t)
  const first = await consumer(t, dir)
  await api('cat', 'send', { ...shout, reply_to: null })
  const stale = await first.next()
  first.kill()
  await first.exit
  const who = { member_id: 'dragon' }
  await api('admin', 'change', { ...who, can_read: false })
  await restart()
  await api('admin', 'change', { ...who, can_read: true })
  const fresh = await consumer(t, dir)
  const { message } = await api('cat', 'send', {
    text: '回来了吗', client_message_id: 'fresh', reply_to: 'm008'
  })
  const event = await fresh.next()
  assert.notEqual(event.notification_id, stale.notification_id)
  assert.equal(event.target_message_id, message.message_id)
  fresh.ack(event.notification_id)
  await until(() => state().notification_outbox[1].status === 'delivered')
  assert.deepEqual(state().notification_outbox.map(row => row.status), ['suppressed', 'delivered'])
})

// Inkpaw's seating chart (Issue #4, P1 + P3). The cat and the dragon sit at one table,
// the wolf sends three invitations with the same words, each a new message.
// ① both hear it. ② goes out while the cat is outside: only the dragon hears it.
// The cat reconnects and comes back in: ② is still nothing for the cat.
// ③ after the cat is back: both hear it, so the door also lets the cat back in.
test('座位表 ①②③: same words, new ids, cat out for ②, back for ③', { timeout: 12000 }, async t => {
  const { api, state, bridge, session } = await setup(t)
  const invite = (id, mentions) => ({ text: '缺一，来不来', mentions, client_message_id: id })
  const cat = await bridge('cat')
  const dragon = await bridge('dragon')

  const one = (await api('wolf', 'send', invite('1', ['cat', 'dragon']))).message
  await until(() => cat.events.length === 1 && dragon.events.length === 1)

  const oldCat = session('cat').token
  await api('admin', 'leave', { member_id: 'cat' })
  // The server closes the cat's stream; reconnecting with the old session is refused below.
  assert.equal(await cat.done, undefined)

  // Naming someone who has left fails with the seat rule's own reason.
  assert.deepEqual(await api('wolf', 'send', invite('2a', ['cat', 'dragon']), 403), { error: 'SEAT_INACTIVE' })
  const two = (await api('wolf', 'send', invite('2', ['dragon']))).message
  assert.notEqual(two.message_id, one.message_id)
  await until(() => dragon.events.length === 2)
  assert.equal(dragon.events[1].target_message_id, two.message_id)
  assert.notEqual(dragon.events[1].notification_id, dragon.events[0].notification_id)

  // The old session is gone: no bell, no list, no letter.
  for (const action of ['bell', 'notifications', 'message', 'bell_check']) {
    const res = await fetch(session('dragon').url + '/api/' + action, {
      method: 'POST', headers: { authorization: 'Bearer ' + oldCat, 'content-type': 'application/json' },
      body: JSON.stringify({ ...room, message_id: two.message_id, notification_id: dragon.events[1].notification_id })
    })
    assert.equal(res.status, 401, action)
    await res.body?.cancel()
  }

  await api('admin', 'join', { member_id: 'cat' })
  const back = await bridge('cat')
  await delay(150)
  assert.deepEqual(back.events, [])
  assert.deepEqual((await api('cat', 'notifications')).notifications, [])

  const three = (await api('wolf', 'send', invite('3', ['cat', 'dragon']))).message
  await until(() => back.events.length === 1 && dragon.events.length === 3)
  assert.equal(back.events[0].target_message_id, three.message_id)
  assert.deepEqual(cat.events.map(e => e.target_message_id), [one.message_id])

  const catRows = () => state().notification_outbox.filter(n => n.recipient_id === 'cat')
  await until(() => catRows().every(n => n.status === 'delivered'))
  assert.deepEqual(catRows().map(n => [n.target_message_id, n.status]),
    [[one.message_id, 'delivered'], [three.message_id, 'delivered']])
  t.diagnostic('① cat+dragon, ② dragon only, cat back: ② empty, ③ cat+dragon')
})

// Issue #4, P2. A wake frame is already on the wire when the seat loses read access.
// The receiver re-checks with its current session before saving or waking anyone.
test('wake on the wire, read revoked before the receiver opens it: nothing saved, nobody woken', { timeout: 10000 }, async t => {
  const { dir, api, state, bridge, session } = await setup(t)
  const real = globalThis.fetch
  let revoked = false
  globalThis.fetch = async (url, options) => {
    if (!revoked && String(url).endsWith('/api/bell_check')) {
      revoked = true
      const admin = readSessions(dir).admin
      const res = await real(session('dragon').url + '/local/change', {
        method: 'POST', headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
        body: JSON.stringify({ ...room, member_id: 'dragon', can_read: false })
      })
      assert.equal(res.status, 200)
      await res.json()
    }
    return real(url, options)
  }
  t.after(() => { globalThis.fetch = real })
  const woken = []
  const saved = inbox(dir, e => woken.push(e), { room_id: 'r1', member_id: 'dragon' })
  const dragon = await bridge('dragon', saved)
  await api('wolf', 'send', { text: '缺一', mentions: ['dragon'], client_message_id: 'race' })
  await until(() => revoked)
  await dragon.done
  assert.deepEqual(woken, [])
  assert.deepEqual(readdirSync(join(dir, 'bell-inbox', 'r1', 'dragon')), [])
  assert.equal(state().notification_outbox[0].status, 'suppressed')
})

test('bell_check: only the current seat, only while it may still read', async t => {
  const { api, state } = await setup(t)
  await api('wolf', 'send', { text: '缺一', mentions: ['dragon'], client_message_id: 'c1' })
  const { notification_id } = state().notification_outbox[0]
  assert.deepEqual(await api('dragon', 'bell_check', { notification_id }), { ok: true, notification_id })
  assert.deepEqual(await api('twin', 'bell_check', { notification_id }, 404), { error: 'NOTIFICATION_NOT_FOUND' })
  await api('dragon', 'bell_check', { notification_id }, 403, 'web')
  await api('admin', 'change', { member_id: 'dragon', can_read: false })
  assert.deepEqual(await api('dragon', 'bell_check', { notification_id }, 403), { error: 'FORBIDDEN' })
  await api('admin', 'change', { member_id: 'dragon', can_read: true })
  await api('admin', 'leave', { member_id: 'dragon' })
  await api('admin', 'join', { member_id: 'dragon' })
  assert.deepEqual(await api('dragon', 'bell_check', { notification_id }, 404), { error: 'NOTIFICATION_NOT_FOUND' })
})

// Issue #4, P4. Each member's bridge can run from its own credential file and writes
// to its own inbox folder; the shared sessions.json is not needed.
test('own credential file and own inbox per member; gone seats lose their file', { timeout: 10000 }, async t => {
  const { dir, api } = await setup(t)
  const file = join(dir, 'members', 'r1', 'dragon.json')
  const own = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(Object.keys(own).sort(), ['mcp', 'member_id', 'room_id', 'seat_id', 'url', 'web'])
  assert.equal(own.member_id, 'dragon')
  assert.ok(!JSON.stringify(own).includes(readSessions(dir).admin))
  const events = []
  const ctrl = new AbortController()
  const ready = Promise.withResolvers()
  const done = listen({ ...room, url: own.url, token: own.mcp, signal: ctrl.signal, ready: ready.resolve,
    receive: inbox(dir, e => events.push(e), { room_id: 'r1', member_id: 'dragon' }) }).catch(e => e)
  t.after(async () => { ctrl.abort(); await done })
  await ready.promise
  await api('wolf', 'send', { text: '缺一', mentions: ['dragon'], client_message_id: 'own' })
  await until(() => events.length === 1)
  assert.deepEqual(readdirSync(join(dir, 'bell-inbox', 'r1', 'dragon')), [events[0].notification_id + '.json'])
  assert.throws(() => inbox(dir, () => {}, { room_id: 'r1', member_id: '../x' }), /INVALID_OWNER/)
  await api('admin', 'leave', { member_id: 'dragon' })
  assert.equal(existsSync(file), false)
})
