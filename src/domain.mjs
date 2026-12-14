import { delivery, reconcile } from './doorbell.mjs'
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { conversationAdapter } from './adapters/conversation.mjs'
import { seatAdapter, validateSeat } from './adapters/seats.mjs'
import { check, fields, isId } from './adapters/validation.mjs'

function importSample(dir) {
  const sample = JSON.parse(readFileSync(join(dir, 'room.json'), 'utf8'))
  check(sample.fixture_id === 'room-00-smoke-v0' && sample.room_id === 'r1', 'INVALID_FIXTURE')
  const { seats, avatars, images, messages, cursors, notifications } = sample
  const blobs = {}
  for (const image of images) {
    check(image.room_id === 'r1' && image.content_type === 'image/png' &&
      /^[A-Za-z0-9_-]+\.png$/.test(image.file), 'INVALID_FIXTURE')
    const bytes = readFileSync(join(dir, image.file))
    check(createHash('sha256').update(bytes).digest('hex') === image.sha256, 'IMAGE_HASH_MISMATCH')
    blobs[image.sha256] = bytes.toString('base64')
  }
  for (const seat of seats) validateSeat(seat)
  check(messages.length === 89 && messages.every((m, i) => m.room_id === 'r1' && m.seq === i + 1) &&
    new Set(messages.map(m => m.message_id)).size === messages.length, 'INVALID_FIXTURE')

  // r2 is a negative control. The image bytes are shared, never its room-scoped ID.
  const dragon = seats.find(s => s.member_id === 'dragon')
  seats.push({ ...dragon, room_id: 'r2', seat_id: 'r2-dragon-1' },
    { ...dragon, room_id: 'r2', member_id: 'other', seat_id: 'r2-other-1',
      display_name: '隔壁客人', avatar_id: 'avatar-other' })
  avatars.push({ avatar_id: 'avatar-other', glyph: '🌙' })
  images.push({ ...images.find(i => i.image_id === 'img00'), room_id: 'r2', image_id: 'r2-img00' })
  messages.push({
    room_id: 'r2', message_id: 'r2-m001', seq: 1, sender_id: 'other', sender_seat_id: 'r2-other-1',
    created_at: messages[0].created_at, text: '只在隔壁房间', image_id: 'r2-img00', reply_to: null, mentions: []
  })
  return {
    rooms: [{ room_id: 'r1', name: '小客厅' }, { room_id: 'r2', name: '隔壁房间' }],
    seats, avatars, images, blobs, messages, cursors, notifications,
    receipts: [], ticketKey: randomBytes(32).toString('hex')
  }
}

// The HTTP service is the sole writer. Publish a new snapshot only after a successful rename.
function save(file, snapshot) {
  const tmp = file + '.' + randomUUID() + '.tmp'
  try {
    writeFileSync(tmp, JSON.stringify(snapshot), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

function imageAction(state, actor, authorize, action, args, now) {
  const issue = action === 'image_ticket'
  const allowed = ['room_id', 'message_id', 'image_id', 'variant']
  fields(args, issue ? allowed : [...allowed, 'ticket'])
  const { room_id, message_id, image_id, variant, ticket } = args
  check(isId(message_id) && isId(image_id) && ['original', 'thumb'].includes(variant))
  authorize('read_message', { message_id })
  authorize('read_image', { message_id, image_id })
  const sign = expires => createHmac('sha256', state.ticketKey)
    .update(JSON.stringify([actor.member_id, room_id, actor.seat_id, actor.seat_epoch,
      message_id, image_id, variant, expires])).digest('base64url')
  if (issue) {
    const expires = now + 5 * 60_000
    return { ticket: expires + '.' + sign(expires) }
  }
  const parts = typeof ticket === 'string' && /^(\d{1,16})\.([A-Za-z0-9_-]{43})$/.exec(ticket)
  check(parts && Number(parts[1]) > now &&
    timingSafeEqual(Buffer.from(parts[2]), Buffer.from(sign(Number(parts[1])))), 'IMAGE_TICKET_INVALID', 403)
  // The 96 × 64 fixture doubles as its thumbnail. The two variants still require distinct tickets.
  const image = state.images.find(i => i.room_id === room_id && i.image_id === image_id)
  return { content_type: image.content_type, data: state.blobs[image.sha256] }
}

// Legacy snapshots indexed progress and receipts by seat. Never reactivate that seat.
// Merge progress monotonically. Keep all historical sends, earliest receipt wins.
function upgradeHistory(state) {
  const owners = new Map(state.seats.map(s => [s.seat_id, s]))
  const bookmarks = new Map()
  for (const row of [...state.cursors, ...state.receipts]) {
    if (row.member_id != null) continue
    const owner = owners.get(row.seat_id)
    check(owner && owner.room_id === row.room_id, 'INVALID_HISTORY')
    row.member_id = owner.member_id
  }
  for (const { room_id, member_id, cursor_seq } of state.cursors) {
    const key = JSON.stringify([room_id, member_id])
    if (!bookmarks.has(key) || bookmarks.get(key).cursor_seq < cursor_seq)
      bookmarks.set(key, { room_id, member_id, cursor_seq })
  }
  state.cursors = [...bookmarks.values()]
}

export function createDomain({ dir, fixtureDir = join(import.meta.dirname, '..'), now = Date.now }) {
  const file = join(dir, 'room-state.json')
  const timestamp = () => new Date(now()).toISOString()
  let state
  if (existsSync(file)) state = JSON.parse(readFileSync(file, 'utf8'))
  else {
    state = importSample(fixtureDir)
    save(file, state)
  }

  upgradeHistory(state)

  function transact(operation) {
    const next = structuredClone(state)
    const result = operation(next)
    reconcile(next, timestamp)
    save(file, next)
    state = next
    return structuredClone(result)
  }

  function dispatch(snapshot, seat_id, action, args) {
    const actor = snapshot.seats.find(s => s.seat_id === seat_id && !s.left_at)
    check(actor, 'SEAT_INACTIVE', 403)
    check(isId(args?.room_id))
    check(actor.room_id === args.room_id, 'FORBIDDEN', 403)
    const seats = seatAdapter(snapshot, timestamp)
    const authorize = (operation, target = {}) => {
      const result = seats.can(actor.member_id, actor.room_id, operation, { ...target, seat_id })
      check(result.ok, result.reason, 403)
    }
    authorize('read_room')
    const chat = conversationAdapter({ state: snapshot, seats, actor, authorize, timestamp })
    switch (action) {
      case 'bell_next':
      case 'bell_receipt':
      case 'bell_check':
        return delivery(snapshot, actor, authorize, args,
          { bell_next: 'next', bell_receipt: 'receipt', bell_check: 'check' }[action], timestamp)
      case 'room': {
        fields(args, ['room_id'])
        const room = snapshot.rooms.find(r => r.room_id === actor.room_id)
        const members = snapshot.seats.filter(s => !s.left_at && s.room_id === actor.room_id).map(seats.present)
        return { ...room, self: seats.present(actor), members, cursor_seq: chat.cursor_seq, last_seq: chat.last_seq }
      }
      case 'messages': return chat.messages(args)
      case 'message': return chat.message(args)
      case 'notifications': return chat.notifications(args)
      case 'handle_notification': return chat.handleNotification(args)
      case 'send_status': return chat.sendStatus(args)
      case 'send': return chat.send(args)
      case 'confirm': return chat.confirm(args)
      case 'image_ticket':
      case 'image': return imageAction(snapshot, actor, authorize, action, args, now())
      default: check(false, 'UNKNOWN_ACTION', 404)
    }
  }

  return {
    seats: () => state.seats.filter(s => !s.left_at).map(seatAdapter(state, timestamp).present),
    join: args => transact(next => seatAdapter(next, timestamp).join(args)),
    leave: args => transact(next => seatAdapter(next, timestamp).leave(args)),
    change: args => transact(next => seatAdapter(next, timestamp).change(args)),
    call(seat_id, action, args) {
      const run = snapshot => dispatch(snapshot, seat_id, action, args)
      // Only a direct lookup of the target counts as an open, never list or quote.
      if (action === 'message') {
        const index = state.notification_outbox?.findIndex(n => n.recipient_seat_id === seat_id &&
          n.room_id === args?.room_id && n.target_message_id === args?.message_id && !n.opened_at)
        if (index >= 0) return transact(next => {
          const result = run(next)
          next.notification_outbox[index].opened_at = timestamp()
          return result
        })
      }
      if (['send', 'handle_notification', 'confirm', 'bell_receipt'].includes(action)) return transact(run)
      return structuredClone(run(state))
    }
  }
}
