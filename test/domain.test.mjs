import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import fixture from '../room.json' with { type: 'json' }
import { createDomain } from '../src/domain.mjs'

const root = join(import.meta.dirname, '..')
const dragon = { room_id: 'r1', member_id: 'dragon' }
const picture = { message_id: 'm012', image_id: 'img00', variant: 'thumb' }

function directory(t) {
  const dir = mkdtempSync(join(root, '.tmp-room00-domain-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }))
  return dir
}

function setup(t) {
  const dir = directory(t)
  let clock = Date.parse('2026-12-01T21:07:00+08:00')
  const options = { dir, now: () => clock }
  const db = createDomain(options)
  const as = (seat_id, room_id = 'r1') =>
    (action, args = {}) => db.call(seat_id, action, { room_id, ...args })
  return { db, as, call: as('r1-dragon-1'), options, tick(ms) { clock += ms } }
}

test('导入前核对图片 SHA-256 和旁听配置，拒绝写入错误样例', t => {
  const dir = directory(t)
  const options = { dir, fixtureDir: dir }
  const sample = structuredClone(fixture)
  const photo = join(dir, '00.png')
  copyFileSync(join(root, 'room.json'), join(dir, 'room.json'))
  writeFileSync(photo, 'wrong bytes')
  assert.throws(() => createDomain(options), { code: 'IMAGE_HASH_MISMATCH' })
  copyFileSync(join(root, '00.png'), photo)
  sample.seats.find(s => s.role === 'spectator').can_speak = true
  writeFileSync(join(dir, 'room.json'), JSON.stringify(sample))
  assert.throws(() => createDomain(options), { code: 'SPECTATOR_CANNOT_SPEAK' })
  assert.ok(!existsSync(join(dir, 'room-state.json')))
})

test('创建成员、改权限和重新入席总是检查角色约束，旧消息保留原头像和名字', t => {
  const { db, as, call } = setup(t)
  const person = { room_id: 'r1', member_id: 'new' }
  const contradiction = { ...person, role: 'spectator', can_speak: true }
  assert.throws(() => db.join(contradiction), { code: 'SPECTATOR_CANNOT_SPEAK' })
  const display_name = '很长的名字'.repeat(18)
  const seat = db.join({ ...person, display_name, glyph: '🍊' })
  assert.throws(() => db.join(person), { status: 409 })
  assert.throws(() => db.change(contradiction), { code: 'SPECTATOR_CANNOT_SPEAK' })
  const sent = as(seat.seat_id)('send', fixture.send_input).message
  db.leave(person)
  db.join({ ...person, display_name: '新名字', glyph: '🍏' })
  const { message } = call('message', { message_id: sent.message_id })
  assert.equal(message.display_name, display_name)
  assert.equal(message.glyph, '🍊')
  const members = call('room').members.filter(m => m.member_id === person.member_id)
  assert.deepEqual(members.map(m => m.display_name), ['新名字'])
  assert.throws(() => as(seat.seat_id)('room'), { code: 'SEAT_INACTIVE' })
})

test('顺读只接受有效的显式确认，翻页和处理提醒不推进，确认结果持久化', t => {
  const { call, options } = setup(t)
  const visible = call('messages', { after_seq: 10, limit: 3 }).messages
  assert.deepEqual(visible.map(m => m.seq), [11, 12, 13])
  assert.equal(visible[2].quoted.message_id, 'm012')
  call('handle_notification', { notification_id: 'n013' })
  for (const seq of [-1, 8.5, 90, null, '10']) assert.throws(() => call('confirm', { seq }), { status: 400 })
  for (const params of [{ after_seq: -1 }, { limit: 0 }, { limit: 101 }])
    assert.throws(() => call('messages', params), { status: 400 })
  assert.equal(call('room').cursor_seq, 8)
  call('confirm', { seq: 9 })
  const reopened = createDomain(options)
  const next = reopened.call('r1-dragon-1', 'messages', { room_id: 'r1' })
  assert.equal(next.cursor_seq, 9)
  assert.equal(next.messages[0].seq, 10)
})

test('发送请求按成员和房间隔离，换座仍认回原话，房内顺序递增，消息 ID 在两房间唯一', t => {
  const { db, as, call } = setup(t)
  const nextRoom = as('r2-dragon-1', 'r2')
  const first = call('send', fixture.send_input).message
  const second = as('r1-twin-1')('send', fixture.send_input).message
  const third = nextRoom('send', { ...fixture.send_input, room_id: 'r2', reply_to: 'r2-m001' }).message
  db.leave(dragon)
  const newSeat = db.join(dragon)
  const current = as(newSeat.seat_id)
  const fourth = current('send', fixture.send_input).message
  assert.deepEqual([first.seq, second.seq, third.seq, fourth.seq], [90, 91, 2, 90])
  assert.deepEqual(fourth, first)
  const history = current('messages', { after_seq: 0, limit: 100 }).messages
  assert.ok(history.every((m, i) => m.seq === i + 1))
  const all = history.concat(nextRoom('messages').messages)
  assert.equal(new Set(all.map(m => m.message_id)).size, all.length)
  assert.equal(current('room').cursor_seq, 8)
})

test('错误请求既不消耗顺序号也不产生部分提醒，外部值无法篡改已保存记录', t => {
  const { call, as } = setup(t)
  for (const fields of [{ text: ' ' }, { mentions: ['twin', 'unknown'] },
    { mentions: ['twin', 'twin'] }, { sender_id: 'cat' }, { image_id: 'r2-img00' }])
    assert.throws(() => call('send', { ...fixture.send_input, ...fields }))
  assert.deepEqual(as('r1-twin-1')('notifications').notifications, [])
  const mentions = ['twin']
  const { message } = call('send', { ...fixture.send_input, mentions })
  assert.equal(message.seq, 90)
  message.mentions.length = 0
  mentions.push('other')
  const { message: saved } = call('message', { message_id: message.message_id })
  assert.deepEqual(saved.mentions, ['twin'])
})

test('图票过期、签名损坏、变更后再恢复原权限均须重新申领', t => {
  const { db, call, tick } = setup(t)
  const request = () => ({ ...picture, ...call('image_ticket', picture) })
  const original = request()
  const denied = args => assert.throws(() => call('image', args), { code: 'IMAGE_TICKET_INVALID', status: 403 })
  assert.equal(call('image', original).data, readFileSync(join(root, '00.png'), 'base64'))
  denied({ ...original, ticket: original.ticket.replace(/\..*/, '.' + 'a'.repeat(43)) })
  db.change({ ...dragon, can_read: false })
  db.change({ ...dragon, can_read: true })
  denied(original)
  const refreshed = request()
  tick(5 * 60_000)
  denied(refreshed)
  assert.ok(call('image', request()).data)
})

test('旧快照合并同房历史座位进度，保留旧回执，不复活旧座', t => {
  const { options, db, call } = setup(t)
  const input = { room_id: 'r1', client_message_id: 'legacy', text: '晚安' }
  const sent = call('send', input)
  db.leave(dragon)
  const fresh = db.join(dragon)
  const path = join(options.dir, 'room-state.json')
  const legacy = JSON.parse(readFileSync(path))
  delete legacy.receipts[0].member_id
  legacy.cursors = [['r1-dragon-1', 8], [fresh.seat_id, 2], ['r2-dragon-1', 1]]
    .map(([seat_id, cursor_seq]) => ({ room_id: seat_id.startsWith('r2') ? 'r2' : 'r1', seat_id, cursor_seq }))
  writeFileSync(path, JSON.stringify(legacy))
  const restored = createDomain(options)
  assert.equal(restored.call(fresh.seat_id, 'room', { room_id: 'r1' }).cursor_seq, 8)
  assert.equal(restored.call('r2-dragon-1', 'room', { room_id: 'r2' }).cursor_seq, 1)
  assert.throws(() => restored.call('r1-dragon-1', 'send', input), { status: 403 })
  assert.deepEqual(restored.call(fresh.seat_id, 'send', input), sent)
})

test('旧版跨座重复发送的 90、91 都保留，查询与重试认回 90，不生成 92', t => {
  const { db, options, call } = setup(t)
  const key = { room_id: 'r1', client_message_id: 'night' }
  const input = { ...key, text: '晚安', mentions: ['cat'] }
  const first = call('send', input).message
  db.leave(dragon)
  const { seat_id } = db.join(dragon)
  const second = db.call(seat_id, 'send', { ...input, client_message_id: 'other' }).message
  const file = join(options.dir, 'room-state.json')
  const legacy = JSON.parse(readFileSync(file))
  for (const r of legacy.receipts) {
    delete r.member_id
    r.client_message_id = key.client_message_id
  }
  writeFileSync(file, JSON.stringify(legacy))
  for (let i = 0; i < 2; i++) {
    const restored = createDomain(options)
    assert.deepEqual(restored.call(seat_id, 'send_status', key),
      { status: 'sent', message_id: first.message_id, seq: 90 })
    assert.deepEqual(restored.call(seat_id, 'send', input).message, first)
    const page = restored.call(seat_id, 'messages', { room_id: 'r1', after_seq: 89 })
    assert.deepEqual(page.messages.map(m => [m.seq, m.message_id]),
      [[90, first.message_id], [91, second.message_id]])
    const after = JSON.parse(readFileSync(file))
    assert.deepEqual(after.notifications, legacy.notifications)
    assert.deepEqual(after.notification_outbox, legacy.notification_outbox)
  }
})
