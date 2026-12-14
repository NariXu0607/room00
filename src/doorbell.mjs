import { check, fields, isId } from './adapters/validation.mjs'
import { seatAdapter } from './adapters/seats.mjs'

// Written in the same snapshot as the message, notification and retry receipt.
// Old snapshots and imported notifications have no queued wakes.
export function enqueue(state, notice, message) {
  const { created_at, sender_id } = message
  const { notification_id, room_id, recipient_id, recipient_seat_id, target_message_id } = notice
  const queue = state.notification_outbox ??= []
  // A noisy pair must not silence an unrelated sender. Retries never reach here.
  const limit = Number(process.env.ROOM_BELL_PER_MINUTE || 6)
  check(Number.isSafeInteger(limit) && limit > 0, 'INVALID_BELL_LIMIT')
  const since = Date.parse(created_at) - 60000
  const recent = queue.filter(q => q.room_id === room_id && q.sender_id === sender_id &&
    q.recipient_id === recipient_id && q.status !== 'limited' && Date.parse(q.created_at) > since)
  queue.push({ notification_id, room_id, recipient_id, recipient_seat_id, target_message_id,
    created_at, sender_id, status: recent.length >= limit ? 'limited' : 'pending' })
}

// The seat a bell was queued for must still hold it. seats.deliverable() is the
// single rule; the member and room are checked too so a seat id cannot be reused.
function deliverable(state, item, timestamp) {
  const seat = state.seats.find(s => s.seat_id === item.recipient_seat_id)
  if (!seat || seat.member_id !== item.recipient_id || seat.room_id !== item.room_id)
    return { ok: false, reason: 'SEAT_INACTIVE' }
  return seatAdapter(state, timestamp).deliverable(item.recipient_seat_id)
}

export function reconcile(state, timestamp) {
  const handled = new Set(state.notifications.filter(n => n.handled).map(n => n.notification_id))
  for (const item of state.notification_outbox ?? []) {
    if (handled.has(item.notification_id)) item.handled_at ??= timestamp()
    if (item.status !== 'pending') continue
    const result = deliverable(state, item, timestamp)
    if (!result.ok && result.reason === 'SEAT_INACTIVE') item.status = 'superseded'
    else if (!result.ok || !result.wake) item.status = 'suppressed'
    else if (item.handled_at)
      item.status = 'handled'
  }
}

// mode: 'next' hands out the next bell, 'receipt' acknowledges one, and 'check'
// lets the receiver confirm, with its current session, that a bell it already got
// is still its to open. A wake frame can be on the wire when the seat is revoked;
// hearing the bell is not the same as being allowed to open the letter.
export function delivery(state, actor, authorize, args, mode, timestamp) {
  const receipt = mode === 'receipt' || mode === 'check'
  fields(args, receipt ? ['room_id', 'notification_id'] : ['room_id'])
  check(actor.role === 'member', 'FORBIDDEN', 403)
  const mine = item => item.recipient_seat_id === actor.seat_id &&
    item.recipient_id === actor.member_id && item.room_id === actor.room_id
  const queue = state.notification_outbox ?? []
  if (receipt) check(isId(args.notification_id))
  const live = row => { const r = deliverable(state, row, timestamp); return r.ok && r.wake }
  const item = queue.find(row => mine(row) && (receipt
    ? row.notification_id === args.notification_id : row.status === 'pending' && live(row)))
  if (receipt) check(item, 'NOTIFICATION_NOT_FOUND', 404)
  if (!item) return null
  authorize('read_message', { message_id: item.target_message_id })
  if (mode === 'check') {
    const result = deliverable(state, item, timestamp)
    check(result.ok, result.reason, 403)
    check(result.wake, 'FORBIDDEN', 403)
    check(['pending', 'delivered'].includes(item.status), 'NOTIFICATION_STALE', 409)
    return { ok: true, notification_id: item.notification_id }
  }
  if (receipt) {
    if (item.status === 'pending') {
      item.status = 'delivered'
      item.delivered_at = timestamp()
    }
    return { status: item.status }
  }
  const { room_id, notification_id, target_message_id, recipient_id, recipient_seat_id } = item
  return { room_id, notification_id, target_message_id, recipient_id, recipient_seat_id }
}

// One local stream per seat. Only one outstanding frame, retried on reconnect.
// No polling. A slow or broken reader cannot block the message writer.
export function streams(domain) {
  const active = new Map()
  function refresh() {
    for (const pump of active.values()) pump()
  }
  function connect(res, headers, seat, args) {
    const next = () => domain.call(seat, 'bell_next', args)
    next() // authorize before writing response headers
    check(!active.has(seat), 'BRIDGE_ALREADY_CONNECTED', 409)
    let sent, timer
    function detach() {
      clearTimeout(timer)
      if (active.get(seat) === pump) active.delete(seat)
    }
    function close() {
      detach()
      res.end()
    }
    function frame(type, data) {
      res.write(JSON.stringify({ type, ...data }) + '\n')
    }
    function pump() {
      try {
        const item = next()
        if (item?.notification_id === sent) return
        clearTimeout(timer)
        sent = item?.notification_id
        if (!item) return
        frame('wake', item)
        timer = setTimeout(close, 30000)
        timer.unref()
      } catch {
        close()
      }
    }
    res.once('close', detach)
    res.writeHead(200, { ...headers, 'Content-Type': 'application/x-ndjson; charset=utf-8' })
    active.set(seat, pump)
    frame('ready', { room_id: args.room_id })
    pump()
  }
  return { connect, refresh }
}
