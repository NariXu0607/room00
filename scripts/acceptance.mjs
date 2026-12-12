import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import fixture from '../room.json' with { type: 'json' }
import { withMcp } from './mcp-client.mjs'

const root = new URL('../', import.meta.url)
const { room_id, send_input, expected } = fixture
const seat = { room_id, member_id: 'dragon' }
const picture = { message_id: 'm012', image_id: 'img00', variant: 'original' }
const twoHoursLater = Date.parse(fixture.messages[7].created_at) + 2 * 3600_000

function api(url, token, room_id, group = 'api') {
  return async (action, args = {}, status = 200) => {
    const response = await fetch(url + '/' + group + '/' + action, {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ room_id, ...args })
    })
    assert.equal(response.status, status, action + ' HTTP ' + response.status)
    const result = await response.json()
    if (status !== 200) {
      assert.deepEqual(Object.keys(result), ['error'], '拒绝时不应附带正文或图片')
      assert.match(result.error, /^[A-Z_]+$/)
    }
    return result
  }
}

// Each case exercises a separate CLI server and data directory, never the running demo.
export async function runIsolated(scenario) {
  const dir = mkdtempSync(join(fileURLToPath(root), '.tmp-acceptance-'))
  const env = { ...process.env, ROOM_DIR: dir, ROOM_PORT: '0' }
  const options = { cwd: root, env, windowsHide: true, timeout: 30_000 }
  const sessions = () => JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'))
  function admin(command, input = {}) {
    execFileSync(process.execPath, ['src/local.mjs', command, JSON.stringify(input)], {
      ...options, stdio: 'ignore'
    })
  }
  let stop
  async function boot(time, reset = false) {
    if (stop) await stop()
    if (reset) admin('reset')
    env.ROOM_NOW = new Date(time).toISOString()
    const child = spawn(process.execPath, ['src/local.mjs', 'start'], {
      ...options, stdio: ['pipe', 'pipe', 'inherit']
    })
    const exit = once(child, 'close')
    stop = async () => {
      stop = null
      if (child.exitCode === null) child.stdin.end('stop\n')
      const [code] = await exit
      assert.equal(code, 0, '本地服务进程未正常退出')
    }
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
    for await (const line of lines) {
      if (line.trim() !== 'READY') continue
      const { url } = sessions()
      assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/)
      function token(member = 'dragon', kind = 'web', room = room_id) {
        const row = sessions().sessions.find(s => s.room_id === room && s.member_id === member)
        assert.ok(row?.[kind], '缺少会话 ' + member + '/' + kind)
        return row[kind]
      }
      const client = (member, kind, room = room_id) => api(url, token(member, kind, room), room)
      return { url, token, client, admin, boot, web: client(), mcp: client('dragon', 'mcp') }
    }
    throw new Error('未收到 READY')
  }
  try {
    return await scenario(await boot(twoHoursLater))
  } finally {
    try { if (stop) await stop() }
    finally { rmSync(dir, { recursive: true, force: true, maxRetries: 3 }) }
  }
}

async function issue(client, input = picture) {
  const { ticket } = await client('image_ticket', input)
  assert.ok(ticket)
  return { ...input, ticket }
}

async function resume(web) {
  const { cursor_seq, messages } = await web('messages', { limit: 1 })
  assert.equal(cursor_seq, expected.unaffected_cursor_seq)
  assert.equal(messages[0].seq, expected.resume_seq)
  return { cursor_seq, first: messages[0].seq, text: messages[0].text }
}

async function overnight({ url, token, web, mcp, boot }) {
  const before = await web('room')
  assert.equal(before.last_seq, 89)
  assert.equal(before.cursor_seq, 8)
  const originalToken = token()
  const { notifications } = await web('notifications')
  assert.deepEqual(notifications, fixture.notifications)
  const { notification_id, target_message_id } = notifications[0]
  const { message, quoted } = await web('message', { message_id: target_message_id })
  assert.deepEqual([message.message_id, quoted.message_id], expected.jump)
  assert.equal(message.text, fixture.messages[12].text)
  assert.equal(quoted.text, fixture.messages[11].text)
  const first = await web('message', { message_id: 'm011' })
  assert.equal(first.message.image_id, quoted.image_id)
  const image = await web('image', await issue(web, {
    message_id: quoted.message_id, image_id: quoted.image_id, variant: 'original'
  }))
  const sha256 = createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex')
  assert.equal(sha256, fixture.images[0].sha256)
  assert.ok((await mcp('handle_notification', { notification_id })).notification.handled)
  const sent = await withMcp({ url, token: token('dragon', 'mcp') }, async ({ call }) => {
    const result = await call('send', send_input)
    assert.ok(!result.isError)
    return result.structuredContent.message
  })
  assert.equal(sent.seq, expected.seq)
  assert.equal(sent.sender_id, expected.sender_id)
  assert.equal(sent.reply_to, expected.reply_to)
  assert.equal(Date.parse(sent.created_at), twoHoursLater)
  const returned = await resume(web)
  const next = await boot(twoHoursLater + 12 * 3600_000)
  assert.ok(next.token() === originalToken, '重启后原网页登录失效')
  const after = await next.web('room')
  assert.equal(after.self.seat_id, before.self.seat_id)
  assert.equal(after.last_seq, 90)
  const restored = await resume(next.web)
  const saved = await next.web('message', { message_id: sent.message_id })
  assert.deepEqual(saved.message, sent)
  assert.equal(saved.quoted.message_id, expected.reply_to)
  assert.ok((await next.web('notifications')).notifications[0].handled)
  const confirmed = await next.mcp('confirm', { seq: 9 })
  assert.equal(confirmed.cursor_seq, 9)
  const stale = await next.mcp('confirm', { seq: 8 })
  assert.equal(stale.cursor_seq, 9)
  const continued = (await next.web('messages')).messages[0].seq
  assert.equal(continued, 10)
  return {
    initial: { last_seq: before.last_seq, cursor_seq: before.cursor_seq, seat_id: before.self.seat_id },
    mention: { notification_id, message: message.message_id, text: message.text,
      quoted: quoted.message_id, caption: quoted.text, image_id: quoted.image_id, sha256 },
    mcp_send: sent, returned, restart: {
      simulated_time: new Date(twoHoursLater + 12 * 3600_000).toISOString(),
      seat_id: after.self.seat_id, saved_reply_id: saved.message.message_id, ...restored
    },
    confirmed, stale_confirm_8: stale, continued
  }
}

async function retry({ mcp, boot }) {
  const results = await Promise.all(Array.from({ length: 6 }, () => mcp('send', send_input)))
  const id = results[0].message.message_id
  assert.ok(results.every(r => r.message.message_id === id))
  const next = await boot(twoHoursLater + 5000)
  const replay = await next.mcp('send', send_input)
  assert.equal(replay.message.message_id, id)
  await next.mcp('send', { ...send_input, text: '另一条消息' }, 409)
  const { messages, last_seq } = await next.web('messages', { after_seq: 89 })
  assert.deepEqual(messages.map(m => m.message_id), [id])
  assert.equal(last_seq, 90)
  return { simultaneous: results.length, after_restart: replay.message.message_id, last_seq }
}

async function identity({ web, mcp, client }) {
  const twin = client('twin', 'mcp')
  const dragonRoom = await web('room')
  const twinRoom = await twin('room')
  assert.equal(twinRoom.self.display_name, dragonRoom.self.display_name)
  assert.notEqual(twinRoom.self.member_id, dragonRoom.self.member_id)
  assert.equal(twinRoom.cursor_seq, 0)
  assert.deepEqual((await twin('notifications')).notifications, [])
  await twin('handle_notification', { notification_id: 'n013' }, 404)
  await twin('messages', { seat_id: dragonRoom.self.seat_id }, 400)
  await twin('notifications', { member_id: 'dragon' }, 400)
  await twin('confirm', { seq: 12 })
  assert.equal((await web('room')).cursor_seq, 8)
  const result = await mcp('send', { ...send_input, text: '@龙', mentions: ['twin'] })
  const inbox = (await twin('notifications')).notifications
  assert.deepEqual(inbox.map(n => n.target_message_id), [result.message.message_id])
  assert.deepEqual((await web('notifications')).notifications, fixture.notifications)
  return { dragon: 'n013', twin: inbox[0].target_message_id, independent_cursors: [8, 12] }
}

async function readOnly({ url, web, mcp, client, token }) {
  const guest = client('guest', 'mcp')
  const observer = client('guest')
  assert.equal((await observer('room')).self.role, 'spectator')
  assert.deepEqual((await observer('notifications')).notifications, [])
  await api(url, token('guest', 'mcp'), room_id, 'local')('change',
    { member_id: 'guest', role: 'member', can_speak: true }, 403)
  await guest('send', send_input, 403)
  await guest('confirm', { seat_id: 'r1-dragon-1', seq: 9 }, 400)
  for (const actor of [web, observer]) {
    await actor('send', send_input, 403)
    await actor('confirm', { seq: 9 }, 403)
    await actor('handle_notification', { notification_id: 'n013' }, 403)
  }
  for (const spoof of [{ sender_id: 'cat' }, { sender_seat_id: 'r1-cat-1' },
    { message_id: 'fake' }, { seq: 91 }]) await mcp('send', { ...send_input, ...spoof }, 400)
  const { last_seq, cursor_seq } = await web('room')
  assert.equal(last_seq, 89)
  assert.equal(cursor_seq, 8)
  return { web_write: 403, spectator_send: 403, spoofed_fields: 400, last_seq, cursor_seq }
}

async function withdrawn({ admin, web, mcp, client }) {
  const cat = client('cat')
  const valid = await issue(cat)
  const old = await issue(web)
  const thumb = await issue(web, { ...picture, variant: 'thumb' })
  assert.ok((await web('image', old)).data)
  assert.ok((await web('image', thumb)).data)
  admin('leave', seat)
  const original = await web('image', old, 401)
  const thumbnail = await web('image', thumb, 401)
  await web('room', {}, 401)
  await mcp('message', { message_id: 'm013' }, 401)
  assert.ok(!(await cat('room')).members.some(m => m.member_id === 'dragon'))
  assert.ok((await cat('image', valid)).data)
  return { before: 200, original: { status: 401, ...original },
    thumbnail: { status: 401, ...thumbnail }, other_member: 200 }
}

async function rejoin({ admin, web, client }) {
  const oldSeat = (await web('room')).self.seat_id
  const oldImage = await issue(web)
  admin('leave', seat)
  admin('join', { ...seat, role: 'spectator' })
  const fresh = client()
  const { self, cursor_seq } = await fresh('room')
  assert.notEqual(self.seat_id, oldSeat)
  assert.equal(cursor_seq, 0)
  assert.deepEqual((await fresh('notifications')).notifications, [])
  await web('room', {}, 401)
  await fresh('image', oldImage, 403)
  await client('dragon', 'mcp')('send', send_input, 403)
  return { previous: oldSeat, current: self.seat_id, role: self.role, cursor_seq }
}

async function permissions({ admin, web, client }) {
  const cat = client('cat')
  const other = await issue(cat)
  const old = await issue(web)
  const initial = (await web('room')).self
  admin('change', { ...seat, can_speak: false })
  const changed = (await web('room')).self
  assert.equal(changed.seat_id, initial.seat_id)
  assert.ok(changed.seat_epoch > initial.seat_epoch)
  await web('image', old, 403)
  const fresh = await issue(web)
  assert.ok((await web('image', fresh)).data)
  admin('change', { ...seat, can_read: false })
  for (const action of ['room', 'messages', 'notifications']) await web(action, {}, 403)
  await web('message', { message_id: 'm013' }, 403)
  await web('image_ticket', picture, 403)
  await web('image', fresh, 403)
  assert.ok((await cat('image', other)).data)
  return { epochs: [initial.seat_epoch, changed.seat_epoch], old_image: 403, other_member: 200 }
}

async function boundaries({ web, mcp, client }) {
  const r2 = client('dragon', 'web', 'r2')
  const foreign = { ...picture, message_id: 'r2-m001', image_id: 'r2-img00' }
  const valid = await issue(web)
  const other = await issue(r2, foreign)
  assert.ok((await r2('image', other)).data)
  await web('room', { room_id: 'r2' }, 403)
  await web('message', { message_id: foreign.message_id }, 403)
  await web('image_ticket', foreign, 403)
  await web('image', { ...valid, ticket: other.ticket }, 403)
  await client('twin')('image', valid, 403)
  await web('image', { ...valid, message_id: 'm011' }, 403)
  await web('image', { ...valid, variant: 'thumb' }, 403)
  for (const foreignKey of [{ image_id: foreign.image_id }, { reply_to: foreign.message_id },
    { mentions: ['other'] }, { room_id: 'r2' }]) await mcp('send', { ...send_input, ...foreignKey }, 403)
  assert.equal((await web('room')).last_seq, 89)
  return { cross_room: 403, different_viewer: 403, reused_image_at_m011: 403, changed_variant: 403 }
}

async function unauthenticated({ url }) {
  for (const name of ['dragon', '龙', 'r1-dragon-1']) {
    // Fetch headers use byte strings. A display name can also arrive URL-encoded.
    await api(url, encodeURIComponent(name), room_id)('room', {}, 401)
  }
  const privateFiles = ['/00.png', '/room.json', '/sessions.json', '/room-state.json',
    '/entry.html', '/.local/entry.html', '/.local/sessions.json', '/evidence/mcp.json']
  for (const path of privateFiles) {
    const response = await fetch(url + path)
    assert.equal(response.status, 404, path)
    await response.body.cancel()
  }
  return { invalid_session: 401, private_files: privateFiles, static_status: 404 }
}

async function resetSample({ boot, token, mcp, admin }) {
  const previous = token()
  await mcp('send', send_input)
  await mcp('confirm', { seq: 9 })
  assert.throws(() => admin('reset'), '服务运行时不允许覆盖存档')
  assert.equal((await mcp('room')).last_seq, 90)
  const fresh = await boot(twoHoursLater, true)
  await api(fresh.url, previous, room_id)('room', {}, 401)
  const { last_seq, cursor_seq } = await fresh.web('room')
  assert.equal(last_seq, 89)
  assert.equal(cursor_seq, 8)
  assert.deepEqual((await fresh.web('notifications')).notifications, fixture.notifications)
  return { last_seq, cursor_seq, previous_session: 401 }
}

export const scenarios = {
  '顺读与隔夜重启': overnight,
  '并发重试且重启后去重': retry,
  '同名成员提醒与书签': identity,
  '只读旁听与冒名写入': readOnly,
  '撤席后原图与缩略图': withdrawn,
  '重新入席': rejoin,
  '同座位变更权限': permissions,
  '跨房与看图凭据': boundaries,
  '身份鉴别与静态目录': unauthenticated,
  '停服重置样例': resetSample
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const report = { fixture: fixture.fixture_id, scope: '本地模拟时钟、独立服务进程与测试适配器' }
  for (const [name, scenario] of Object.entries(scenarios)) {
    report[name] = await runIsolated(scenario)
    console.log('✓', name)
  }
  mkdirSync(new URL('evidence/', root), { recursive: true })
  writeFileSync(new URL('evidence/acceptance.json', root), JSON.stringify(report, null, 2) + '\n')
}
