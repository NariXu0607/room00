import test from 'node:test'
import assert from 'node:assert/strict'
import { seatAdapter } from '../src/adapters/seats.mjs'

function room() {
  const state = {
    rooms: [{ room_id: 'r1', name: 'test' }, { room_id: 'r2', name: 'other' }],
    seats: [], avatars: [], images: [], messages: [{ room_id: 'r1', message_id: 'm008', seq: 8 }]
  }
  let t = 0
  const seats = seatAdapter(state, () => new Date(Date.UTC(2026, 0, 1, 0, 0, t++)).toISOString())
  return { state, seats }
}

test('recipient: a member who has left cannot be mentioned', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'dragon', display_name: '龙' })
  seats.leave({ room_id: 'r1', member_id: 'dragon' })
  assert.deepEqual(seats.recipient('dragon', 'r1'), { ok: false, reason: 'SEAT_INACTIVE' })
})

test('recipient: spectators are listed but not woken', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'guest', role: 'spectator' })
  const r = seats.recipient('guest', 'r1')
  assert.equal(r.ok, true)
  assert.equal(r.wake, false)
})

test('deliverable: a bell queued for an old seat is dropped after leave and re-entry', () => {
  const { seats } = room()
  const first = seats.join({ room_id: 'r1', member_id: 'dragon' })
  const queued = seats.recipient('dragon', 'r1')
  seats.leave({ room_id: 'r1', member_id: 'dragon' })
  const second = seats.join({ room_id: 'r1', member_id: 'dragon' })
  assert.notEqual(first.seat_id, second.seat_id)
  assert.deepEqual(seats.deliverable(queued.seat_id), { ok: false, reason: 'SEAT_INACTIVE' })
  assert.equal(seats.recipient('dragon', 'r1').seat_id, second.seat_id)
})

test('deliverable: losing only the right to speak keeps the seat and the missed bell', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'dragon' })
  const queued = seats.recipient('dragon', 'r1')
  const after = seats.change({ room_id: 'r1', member_id: 'dragon', can_speak: false })
  assert.equal(after.seat_id, queued.seat_id)
  assert.equal(after.seat_epoch, queued.seat_epoch + 1)
  assert.equal(seats.deliverable(queued.seat_id).ok, true)
})

test('deliverable: losing read access drops the bell', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'dragon' })
  const queued = seats.recipient('dragon', 'r1')
  seats.change({ room_id: 'r1', member_id: 'dragon', can_read: false })
  assert.deepEqual(seats.deliverable(queued.seat_id), { ok: false, reason: 'FORBIDDEN' })
})

test('deliverable: moved to the spectator bench means listed, not woken', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'dragon' })
  const queued = seats.recipient('dragon', 'r1')
  seats.change({ room_id: 'r1', member_id: 'dragon', role: 'spectator' })
  assert.deepEqual(seats.deliverable(queued.seat_id), { ok: true, reason: null, wake: false })
})

test('namesakes are judged by member_id, not display name', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'dragon', display_name: '龙' })
  seats.join({ room_id: 'r1', member_id: 'twin', display_name: '龙' })
  seats.change({ room_id: 'r1', member_id: 'twin', can_speak: false })
  assert.equal(seats.can('dragon', 'r1', 'speak').ok, true)
  assert.equal(seats.can('twin', 'r1', 'speak').ok, false)
})

test('a seat in one room says nothing about another room', () => {
  const { seats } = room()
  seats.join({ room_id: 'r1', member_id: 'dragon' })
  assert.deepEqual(seats.recipient('dragon', 'r2'), { ok: false, reason: 'SEAT_INACTIVE' })
})
