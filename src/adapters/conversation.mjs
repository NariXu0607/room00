import { enqueue } from '../doorbell.mjs'
import { randomUUID } from 'node:crypto'
import { check, fields, isId } from './validation.mjs'

// Test replacement for message history, mentions and explicit reading progress.
export function conversationAdapter({ state, seats, actor, authorize, timestamp }) {
  const { room_id, seat_id, member_id } = actor
  const cursor = state.cursors.find(c => c.room_id === room_id && c.member_id === member_id)
  const cursor_seq = cursor?.cursor_seq ?? 0
  const last_seq = state.messages.findLast(m => m.room_id === room_id)?.seq ?? 0

  function original(message_id) {
    authorize('read_message', { message_id })
    const message = state.messages.find(m => m.room_id === room_id && m.message_id === message_id)
    check(message, 'FORBIDDEN', 403)
    // A former member's name and avatar still belong to the original seat.
    const source = state.seats.find(s => s.room_id === room_id && s.seat_id === message.sender_seat_id)
    const { display_name, glyph } = seats.present(source)
    return { ...message, display_name, glyph }
  }

  function withQuote(message_id) {
    const message = original(message_id)
    return { message, quoted: message.reply_to ? original(message.reply_to) : null }
  }

  function messages(args) {
    fields(args, ['room_id', 'after_seq', 'limit'])
    const { after_seq = cursor_seq, limit = 30 } = args
    check(Number.isSafeInteger(after_seq) && after_seq >= 0)
    check(Number.isSafeInteger(limit) && limit > 0 && limit <= 100)
    const page = state.messages.filter(m => m.room_id === room_id && m.seq > after_seq)
      .slice(0, limit).map(m => {
        const { message, quoted } = withQuote(m.message_id)
        return { ...message, quoted }
      })
    return { messages: page, cursor_seq, last_seq }
  }

  function message(args) {
    fields(args, ['room_id', 'message_id'])
    check(isId(args.message_id))
    return withQuote(args.message_id)
  }

  function confirm(args) {
    fields(args, ['room_id', 'seq'])
    const { seq } = args
    check(Number.isSafeInteger(seq) && seq >= 0 && seq <= last_seq)
    if (seq > cursor_seq) {
      if (cursor) cursor.cursor_seq = seq
      else state.cursors.push({ room_id, member_id, cursor_seq: seq })
    }
    return { cursor_seq: Math.max(cursor_seq, seq) }
  }

  const mine = n => n.room_id === room_id && n.recipient_id === member_id &&
    n.recipient_seat_id === seat_id

  function notifications(args) {
    fields(args, ['room_id'])
    return { notifications: state.notifications.filter(mine) }
  }

  function handleNotification(args) {
    fields(args, ['room_id', 'notification_id'])
    check(isId(args.notification_id))
    const notification = state.notifications.find(n => mine(n) && n.notification_id === args.notification_id)
    check(notification, 'NOTIFICATION_NOT_FOUND', 404)
    notification.handled = true
    return { notification }
  }

  function receiptFor(client_message_id) {
    let first
    for (const r of state.receipts) {
      if (r.room_id !== room_id || r.member_id !== member_id ||
          r.client_message_id !== client_message_id) continue
      if (!first || original(r.message_id).seq < original(first.message_id).seq) first = r
    }
    return first
  }

  function sendStatus(args) {
    fields(args, ['room_id', 'client_message_id'])
    check(isId(args.client_message_id))
    const receipt = receiptFor(args.client_message_id)
    if (!receipt) return { status: 'not_found' }
    const { message_id, seq } = original(receipt.message_id)
    return { status: 'sent', message_id, seq }
  }

  function send(args) {
    authorize('speak')
    fields(args, ['room_id', 'client_message_id', 'text', 'reply_to', 'image_id', 'mentions'])
    const { client_message_id, text = '', reply_to = null, image_id = null, mentions = [] } = args
    check(isId(client_message_id))
    check(typeof text === 'string' && text.length <= 4096 && (text.trim() || image_id))
    check((reply_to === null || isId(reply_to)) && (image_id === null || isId(image_id)))
    check(Array.isArray(mentions) && mentions.every(isId) && new Set(mentions).size === mentions.length)

    const receipt = receiptFor(client_message_id)
    if (receipt) {
      const prev = original(receipt.message_id)
      check(prev.text === text && prev.reply_to === reply_to && prev.image_id === image_id &&
        JSON.stringify(prev.mentions) === JSON.stringify(mentions), 'IDEMPOTENCY_CONFLICT', 409)
      return { message: prev }
    }
    if (reply_to) authorize('read_message', { message_id: reply_to })
    if (image_id) check(state.images.some(i => i.room_id === room_id && i.image_id === image_id),
      'FORBIDDEN', 403)
    // One rule for who a mention or reply reaches: seats.recipient(). A mention of
    // someone who has left fails with SEAT_INACTIVE instead of being silently dropped.
    const recipients = mentions.map(id => {
      const target = seats.recipient(id, room_id)
      check(target.ok, target.reason, 403)
      return { ...target, member_id: id }
    })
    if (reply_to) {
      const parent = original(reply_to)
      const author = seats.recipient(parent.sender_id, room_id)
      if (author.ok && parent.sender_id !== member_id && !mentions.includes(parent.sender_id)) {
        recipients.push({ ...author, member_id: parent.sender_id })
      }
    }
    const message_id = randomUUID()
    state.messages.push({
      message_id, room_id, seq: last_seq + 1, sender_id: member_id, sender_seat_id: seat_id,
      text, reply_to, mentions: [...mentions], image_id, created_at: timestamp()
    })
    state.receipts.push({ room_id, member_id, seat_id, client_message_id, message_id })
    for (const recipient of recipients) {
      const notice = {
        notification_id: randomUUID(), room_id, recipient_id: recipient.member_id,
        recipient_seat_id: recipient.seat_id, target_message_id: message_id, handled: false
      }
      state.notifications.push(notice)
      if (recipient.wake && recipient.member_id !== member_id)
        enqueue(state, notice, state.messages.at(-1))
    }
    return { message: original(message_id) }
  }

  return { cursor_seq, last_seq, messages, message, confirm, notifications, handleNotification, sendStatus, send }
}
