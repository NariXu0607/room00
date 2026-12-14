import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { mkdirSync, writeFileSync, linkSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

// The local inbox is the durable receiver. Publish a complete file once,
// including across retries after a lost HTTP receipt or a process restart.
// With an owner, each member gets its own folder: bell-inbox/<room>/<member>/.
export function inbox(dir, emit, owner) {
  if (owner && !(/^[\w-]+$/.test(owner.room_id) && /^[\w-]+$/.test(owner.member_id)))
    throw Error('INVALID_OWNER')
  const root = owner ? join(dir, 'bell-inbox', owner.room_id, owner.member_id) : join(dir, 'bell-inbox')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  return event => {
    if (!/^[a-f0-9-]{36}$/.test(event.notification_id)) throw Error('INVALID_EVENT')
    const tmp = join(root, randomUUID() + '.tmp')
    try {
      writeFileSync(tmp, JSON.stringify(event), { flag: 'wx', mode: 0o600, flush: true })
      try { linkSync(tmp, join(root, event.notification_id + '.json')) }
      catch (error) {
        if (error.code === 'EEXIST') return
        throw error
      }
    } finally {
      rmSync(tmp, { force: true })
    }
    emit(event)
  }
}

export async function listen({ url, token, room_id, signal, ready, receive }) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(url)) throw Error('LOCAL_ONLY')
  async function post(action, data, signal) {
    const response = await fetch(url + '/api/' + action, {
      method: 'POST', signal, redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
      body: JSON.stringify({ room_id, ...data })
    })
    if (!response.ok) {
      await response.body?.cancel()
      throw Object.assign(Error('Bridge HTTP ' + response.status), { status: response.status })
    }
    return response
  }
  const response = await post('bell', {}, signal)
  const stream = Readable.fromWeb(response.body)
  // Errors surface through the line iterator below; an abort during teardown must
  // not also escape as an unhandled stream error.
  stream.on('error', () => {})
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      const { type, ...event } = JSON.parse(line)
      if (event.room_id !== room_id) throw Error('WRONG_ROOM')
      if (type === 'ready') { ready?.(); continue }
      if (type !== 'wake') throw Error('INVALID_FRAME')
      // Re-check with the current session before anything is saved or anyone woken.
      // A frame already on the wire when the seat was revoked stops here.
      try {
        const timeout = AbortSignal.timeout(5000)
        const ok = await post('bell_check', { notification_id: event.notification_id },
          signal ? AbortSignal.any([signal, timeout]) : timeout)
        await ok.json()
      } catch (error) {
        if (error.status === 403 || error.status === 404 || error.status === 409) continue
        throw error
      }
      await receive(event)
      const timeout = AbortSignal.timeout(5000)
      const ack = await post('bell_receipt', { notification_id: event.notification_id },
        signal ? AbortSignal.any([signal, timeout]) : timeout)
      await ack.json()
    }
  } finally {
    lines.close()
    stream.destroy()
  }
}

export async function runBridge(options) {
  let backoff = 250
  while (!options.signal?.aborted) {
    try {
      await listen({ ...options, async receive(event) {
        await options.receive(event)
        backoff = 250
      } })
    } catch (e) {
      if (options.signal?.aborted) return
      if (e.status >= 400 && e.status < 500 && e.status !== 409) throw e
      console.error('门铃连接中断，准备重连', e.code || e.name)
    }
    await delay(backoff, undefined, { signal: options.signal }).catch(() => {})
    backoff = Math.min(10000, backoff * 2)
  }
}
