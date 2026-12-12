import { randomUUID } from 'node:crypto'
import { check, fields, isId } from './validation.mjs'

export function validateSeat(seat) {
  check(['member', 'spectator'].includes(seat.role))
  check(typeof seat.can_read === 'boolean' && typeof seat.can_speak === 'boolean')
  check(!(seat.role === 'spectator' && seat.can_speak), 'SPECTATOR_CANNOT_SPEAK')
}

// Seat module (door and roster). All lookups use the caller's snapshot.
export function seatAdapter(state, timestamp) {
  const active = (member_id, room_id) => state.seats.find(s =>
    s.member_id === member_id && s.room_id === room_id && !s.left_at)

  function can(member_id, room_id, action, target = {}) {
    const seat = active(member_id, room_id)
    const denied = { ok: false, reason: 'FORBIDDEN' }
    const allowed = { ok: true, reason: null }
    if (!seat || (target.seat_id !== undefined && target.seat_id !== seat.seat_id))
      return { ok: false, reason: 'SEAT_INACTIVE' }
    if (!seat.can_read || (target.room_id !== undefined && target.room_id !== room_id)) return denied
    if (action === 'read_room') return allowed
    if (action === 'speak') return seat.role === 'member' && seat.can_speak ? allowed : denied
    if (action === 'read_message' || action === 'read_image') {
      const message = state.messages.find(m => m.room_id === room_id && m.message_id === target.message_id)
      if (!message) return denied
      if (action === 'read_message') return allowed
      if (message.image_id && message.image_id === target.image_id &&
          state.images.some(i => i.room_id === room_id && i.image_id === target.image_id)) return allowed
    }
    return denied
  }

  function present(seat) {
    const avatar = state.avatars.find(a => a.avatar_id === seat.avatar_id)
    return { ...seat, glyph: avatar?.glyph ?? '◯' }
  }

  function join(input) {
    fields(input, ['room_id', 'member_id', 'display_name', 'glyph', 'role', 'can_read', 'can_speak'])
    const { room_id, member_id, role = 'member', can_read = true, can_speak = role === 'member' } = input
    check(state.rooms.some(r => r.room_id === room_id) && isId(member_id))
    check(!active(member_id, room_id), 'ALREADY_SEATED', 409)
    const previous = state.seats.findLast(s => s.member_id === member_id)
    const { display_name = previous?.display_name ?? member_id,
      glyph = previous ? present(previous).glyph : '◯' } = input
    check(typeof display_name === 'string' && display_name.trim() && display_name.length <= 128)
    check(typeof glyph === 'string' && glyph.trim() && glyph.length <= 32)
    const seat = {
      room_id, member_id, display_name, avatar_id: randomUUID(),
      seat_id: randomUUID(), seat_epoch: 1, role, can_read, can_speak,
      joined_at: timestamp(), left_at: null
    }
    validateSeat(seat)
    state.avatars.push({ avatar_id: seat.avatar_id, glyph })
    state.seats.push(seat)
    return present(seat)
  }

  function current(input) {
    const seat = active(input.member_id, input.room_id)
    check(seat, 'SEAT_INACTIVE', 403)
    return seat
  }

  function leave(input) {
    fields(input, ['room_id', 'member_id'])
    const seat = current(input)
    seat.left_at = timestamp()
    return present(seat)
  }

  function change(input) {
    fields(input, ['room_id', 'member_id', 'role', 'can_read', 'can_speak'])
    const seat = current(input)
    const { role = seat.role, can_read = seat.can_read,
      can_speak = role === 'spectator' ? false : seat.can_speak } = input
    validateSeat({ role, can_read, can_speak })
    if (seat.role !== role || seat.can_read !== can_read || seat.can_speak !== can_speak) {
      Object.assign(seat, { role, can_read, can_speak, seat_epoch: seat.seat_epoch + 1 })
    }
    return present(seat)
  }

  // Who a mention or reply should reach, decided at send time from the person's
  // current seat in this room. No seat: tell the sender the person is not here.
  // Spectators go to the notification list but are not woken.
  function recipient(member_id, room_id) {
    const seat = active(member_id, room_id)
    if (!seat) return { ok: false, reason: 'SEAT_INACTIVE' }
    if (!seat.can_read) return { ok: false, reason: 'FORBIDDEN' }
    return { ok: true, reason: null, seat_id: seat.seat_id, seat_epoch: seat.seat_epoch,
      wake: seat.role === 'member' }
  }

  // Checked again when the bridge delivers. A bell queued for a seat that has since
  // been left is dropped and never moves to the person's new seat. Losing only the
  // right to speak keeps the seat, so a missed bell is still delivered.
  function deliverable(seat_id) {
    const seat = state.seats.find(s => s.seat_id === seat_id)
    if (!seat || seat.left_at) return { ok: false, reason: 'SEAT_INACTIVE' }
    if (!seat.can_read) return { ok: false, reason: 'FORBIDDEN' }
    return { ok: true, reason: null, wake: seat.role === 'member' }
  }

  return { active, can, present, join, change, leave, recipient, deliverable }
}
