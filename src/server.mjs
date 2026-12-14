import { streams } from './doorbell.mjs'
import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { createDomain } from './domain.mjs'
import { lockDirectory, sessionStore } from './sessions.mjs'

export const fixtureDir = fileURLToPath(new URL('../', import.meta.url))
const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/style.css', ['style.css', 'text/css']]
])
const read = new Set(['send_status', 'room', 'messages', 'message', 'notifications', 'image_ticket', 'image'])
const write = new Set(['send', 'confirm', 'handle_notification'])
const manage = new Set(['join', 'change', 'leave'])
const headers = {
  'Cache-Control': 'private, no-store',
  'Content-Security-Policy': "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Resource-Policy': 'same-origin'
}

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

async function input(req) {
  if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') fail(415, 'JSON_REQUIRED')
  let length = 0
  const chunks = []
  for await (const chunk of req) {
    length += chunk.length
    if (length > 65536) fail(413, 'TOO_LARGE')
    chunks.push(chunk)
  }
  let args
  try { args = JSON.parse(Buffer.concat(chunks).toString('utf8')) }
  catch { fail(400, 'INVALID_JSON') }
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail(400, 'INVALID_ARGUMENT')
  return args
}

function handler(url, sessions, domain, close) {
  const bells = streams(domain)
  const host = new URL(url).host
  return async (req, res) => {
    function json(status, data) {
      res.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' })
      res.end(JSON.stringify(data))
    }
    try {
      if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== url)) {
        fail(403, 'LOCAL_ONLY')
      }
      if (req.method === 'GET' && assets.has(req.url)) {
        const [name, type] = assets.get(req.url)
        const data = readFileSync(new URL('../web/' + name, import.meta.url))
        res.writeHead(200, { ...headers, 'Content-Type': type + '; charset=utf-8' })
        res.end(data)
        return
      }
      const match = req.url.match(/^\/(api|local)\/([a-z_]+)$/)
      if (!match || req.method !== 'POST') fail(404, 'NOT_FOUND')
      const [, group, action] = match
      const token = req.headers.authorization?.match(/^Bearer ([\w-]+)$/)?.[1]
      if (group === 'local') {
        if (!sessions.isAdmin(token)) fail(403, 'FORBIDDEN')
        if (action === 'stop') {
          res.once('finish', close)
          json(200, { ok: true })
          return
        }
        if (!manage.has(action)) fail(404, 'NOT_FOUND')
        const result = domain[action](await input(req))
        bells.refresh()
        sessions.refresh(domain.seats())
        json(200, result ?? { ok: true })
        return
      }
      const identity = sessions.identify(token)
      if (!identity) fail(401, 'SESSION_EXPIRED')
      if (action === 'bell' || action === 'bell_receipt' || action === 'bell_check') {
        if (identity.mode !== 'mcp') fail(403, 'READ_ONLY')
        const args = await input(req)
        if (action === 'bell') return bells.connect(res, headers, identity.seat_id, args)
        json(200, domain.call(identity.seat_id, action, args))
        if (action === 'bell_receipt') bells.refresh()
        return
      }
      if (action === 'send_status' && identity.mode !== 'mcp') fail(403, 'READ_ONLY')
      if (!read.has(action) && !write.has(action)) fail(404, 'NOT_FOUND')
      if (identity.mode === 'web' && write.has(action)) fail(403, 'READ_ONLY')
      const args = await input(req)
      json(200, domain.call(identity.seat_id, action, args))
      if (write.has(action)) bells.refresh()
    } catch (error) {
      if (Number.isInteger(error.status) && error.status >= 400 && error.status < 500) {
        json(error.status, { error: error.code })
      } else {
        console.error('本地服务出错', error.code || error.name)
        json(500, { error: 'INTERNAL_ERROR' })
      }
    }
  }
}

export async function start({ dir, port = 4317, now }) {
  const unlock = lockDirectory(dir)
  const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 })
  try {
    const domain = createDomain({ dir, fixtureDir, now })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
    const url = `http://127.0.0.1:${server.address().port}`
    const sessions = sessionStore(dir, url)
    sessions.refresh(domain.seats())
    let closing = false
    const closed = new Promise(resolve => server.once('close', () => { unlock(); resolve() }))
    function close() {
      if (!closing) {
        closing = true
        server.close()
        server.closeAllConnections()
      }
      return closed
    }
    server.on('request', handler(url, sessions, domain, close))
    return { url, token: sessions.token, close, closed }
  } catch (error) {
    server.close()
    unlock()
    throw error
  }
}
