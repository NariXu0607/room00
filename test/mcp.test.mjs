import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import fixture from '../room.json' with { type: 'json' }
import { withMcp } from '../scripts/mcp-client.mjs'
import { fixtureDir, start } from '../src/server.mjs'

const room = { room_id: fixture.room_id }
const picture = { ...room, message_id: 'm012', image_id: 'img00' }

async function setup(t) {
  const dir = await mkdtemp(join(fixtureDir, '.tmp-mcp-'))
  let app
  t.after(async () => {
    await app?.close()
    await rm(dir, { recursive: true, force: true })
  })
  app = await start({ dir, port: 0 })
  return (member, callback, mode = 'mcp') => withMcp({
    url: app.url, token: app.token(member, mode, room.room_id)
  }, async ({ call, tools, trace }) => {
    const ok = async (name, args = room) => {
      const result = await call(name, args)
      assert.ok(!result.isError, name + ' ' + result.content[0].text)
      return result.structuredContent
    }
    const denied = async (name, args, code) => {
      const result = await call(name, args)
      assert.equal(result.isError, true)
      assert.equal(result.structuredContent, undefined)
      assert.equal(result.content.length, 1)
      assert.equal(result.content[0].type, 'text')
      assert.equal(result.content[0].text, code)
    }
    return callback({ ok, denied, call, tools, trace })
  })
}

test('MCP stdio · 握手、工具发现、引用定位、读图和显式确认', async t => {
  const as = await setup(t)
  await as('dragon', async ({ ok, call, tools, trace }) => {
    assert.deepEqual(trace.map(item => item.request.method), ['initialize', 'notifications/initialized', 'tools/list'])
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      'confirm', 'handle_notification', 'image', 'message', 'messages', 'notifications', 'room', 'send', 'send_status'
    ])
    const info = await ok('room')
    assert.equal(info.cursor_seq, 8)
    assert.equal(info.members.filter(s => s.display_name === '龙').length, 2)
    const [notice] = (await ok('notifications')).notifications
    const { message, quoted } = await ok('message', { ...room, message_id: notice.target_message_id })
    assert.deepEqual([message.message_id, quoted.message_id], fixture.expected.jump)
    const { content: [image] } = await call('image', picture)
    assert.equal(image.type, 'image')
    assert.equal(image.mimeType, 'image/png')
    assert.equal(createHash('sha256').update(image.data, 'base64').digest('hex'), fixture.images[0].sha256)
    const { notification } = await ok('handle_notification', { ...room, notification_id: notice.notification_id })
    assert.equal(notification.handled, true)
    assert.equal((await ok('messages')).messages[0].seq, 9)
    assert.equal((await ok('confirm', { ...room, seq: 9 })).cursor_seq, 9)
    assert.equal((await ok('confirm', { ...room, seq: 8 })).cursor_seq, 9)
    assert.equal((await ok('messages')).messages[0].seq, 10)
  })
})

test('MCP stdio · 发图并引用，按身份 @ 同名成员，重试不重复提醒', async t => {
  const as = await setup(t)
  const input = { ...room, client_message_id: 'photo-1', reply_to: 'm012', image_id: 'img00', mentions: ['twin'] }
  const sent = await as('cat', async ({ ok, denied }) => {
    const { message } = await ok('send', input)
    assert.equal(message.sender_id, 'cat')
    assert.equal(message.seq, 90)
    assert.deepEqual((await ok('send', input)).message, message)
    await denied('send', { ...input, text: '不同内容' }, 'IDEMPOTENCY_CONFLICT')
    return message
  })
  await as('twin', async ({ ok, call }) => {
    const { notifications } = await ok('notifications')
    assert.deepEqual(notifications.map(n => n.target_message_id), [sent.message_id])
    const target = { ...room, message_id: sent.message_id }
    const { quoted } = await ok('message', target)
    assert.equal(quoted.message_id, 'm012')
    const thumb = await call('image', { ...target, image_id: sent.image_id, variant: 'thumb' })
    assert.equal(thumb.content[0].type, 'image')
    assert.equal((await ok('room')).cursor_seq, 0)
  })
  await as('dragon', async ({ ok }) => {
    assert.deepEqual((await ok('notifications')).notifications, fixture.notifications)
  })
})

test('MCP stdio · 会话固定，拒绝代发、越权写入、串房和错误图片', async t => {
  const as = await setup(t)
  await as('guest', async ({ ok, denied }) => {
    assert.equal((await ok('room')).cursor_seq, 0)
    assert.deepEqual((await ok('notifications')).notifications, [])
    await denied('send', fixture.send_input, 'FORBIDDEN')
    await denied('send', { ...fixture.send_input, sender_id: 'dragon' }, 'INVALID_ARGUMENTS')
    await denied('confirm', { ...room, seat_id: 'r1-dragon-1', seq: 20 }, 'INVALID_ARGUMENTS')
    await denied('handle_notification', { ...room, notification_id: 'n013' }, 'NOTIFICATION_NOT_FOUND')
    await denied('image', { ...picture, message_id: 'm013' }, 'FORBIDDEN')
    await denied('image', { ...picture, room_id: 'r2' }, 'FORBIDDEN')
    await denied('room', { room_id: 'r2' }, 'FORBIDDEN')
    await denied('join', { ...room, member_id: 'guest' }, 'INVALID_ARGUMENTS')
  })
  await as('dragon', async ({ denied }) => {
    await denied('send', fixture.send_input, 'READ_ONLY')
    await denied('confirm', { ...room, seq: 10 }, 'READ_ONLY')
  }, 'web')
  await as('dragon', async ({ denied, ok }) => {
    await denied('send', { ...fixture.send_input, seq: 90, sender_id: 'cat' }, 'INVALID_ARGUMENTS')
    const info = await ok('room')
    assert.equal(info.last_seq, 89)
    assert.equal(info.cursor_seq, 8)
  })
})
