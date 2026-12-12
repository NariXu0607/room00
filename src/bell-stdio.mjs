import { createInterface } from 'node:readline'
import { runBridge } from './bridge.mjs'

// The parent owns the durable handoff. Never turn a successful pipe write
// into a receipt: the consumer may have exited before saving the event.
export async function stdioBridge(session, input = process.stdin, output = process.stdout) {
  const controller = new AbortController()
  const lines = createInterface({ input, crlfDelay: Infinity })
  let pending
  const stop = () => {
    controller.abort()
    pending?.reject(new Error('CONSUMER_CLOSED'))
  }
  lines.once('close', stop)
  input.once('error', stop)
  output.once('error', stop)
  lines.on('line', line => {
    if (!pending) return
    let ack
    try { ack = JSON.parse(line) } catch { return }
    if (ack?.type === 'accepted' && ack.notification_id === pending.id) pending.resolve()
  })
  const write = frame => output.write(JSON.stringify(frame) + '\n')
  try {
    await runBridge({
      ...session,
      signal: controller.signal,
      ready: () => write({ type: 'ready', room_id: session.room_id }),
      async receive(event) {
        controller.signal.throwIfAborted()
        const wait = Promise.withResolvers()
        pending = { id: event.notification_id, ...wait }
        const timer = setTimeout(() => wait.reject(new Error('CONSUMER_TIMEOUT')), 15000)
        try {
          write({ type: 'wake', ...event })
          await wait.promise
        } finally {
          clearTimeout(timer)
          pending = undefined
        }
      }
    })
  } finally {
    lines.close()
    input.pause()
    input.off('error', stop)
    output.off('error', stop)
  }
}
