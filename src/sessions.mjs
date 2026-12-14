import { randomBytes } from 'node:crypto'
import {
  mkdirSync, existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync
} from 'node:fs'
import { join } from 'node:path'

const secret = () => randomBytes(32).toString('base64url')

export function readSessions(dir) {
  return JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8'))
}

// A convenience file for the local operator only. The HTTP server never serves it.
function entryPage(url, entries) {
  const names = new Map([['dragon', '🐉　龙'], ['twin', '🐳　龙'], ['guest', '🍵　观众']])
  const links = entries.filter(s => s.room_id === 'r1' && names.has(s.member_id))
    .map(s => `<a href="${url}/#r1/${s.web}" target="_blank" rel="noreferrer noopener">
      ${names.get(s.member_id)} <small>${s.member_id}</small> <span>进入 ↗</span></a>`)
  return `<!doctype html><html lang="zh-CN"><meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="referrer" content="no-referrer"><title>小客厅 · 本机入口</title>
  <style>
    body{font:16px/1.6 system-ui,sans-serif;background:#f5f5f6;margin:12vh auto;padding:20px;max-width:400px}
    a{display:block;color:#171717;text-decoration:none;font-weight:600;background:white;border-radius:16px;padding:18px;margin:12px 0}
    a:hover{box-shadow:0 3px 15px #0001}
    p,small{color:#65656b;font-weight:400;font-size:14px}small{margin-left:8px}span{float:right;font-size:14px}
  </style><h1>小客厅</h1><p>选择一个只读视角。每个链接在独立标签页打开。</p>
  ${links.join('')}<p>这是本机测试入口，请勿转发。服务停止后，可在项目目录运行 <code>npm start</code> 重开。</p></html>`
}

// Only the process owning the local directory may write to its in-memory domain.
export function lockDirectory(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'server.lock')
  try {
    writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    const pid = Number(readFileSync(path, 'utf8'))
    try {
      if (Number.isSafeInteger(pid) && pid > 0) process.kill(pid, 0)
    } catch (status) {
      if (status.code !== 'ESRCH') throw status
      unlinkSync(path)
      return lockDirectory(dir)
    }
    throw new Error('此目录已有服务在运行，请先停止该服务。')
  }
  return () => unlinkSync(path)
}

// One credential file per seated member: members/<room>/<member>.json, holding only
// that member's own tokens. A bridge started with ROOM_SESSION_FILE pointing at it
// never needs sessions.json, which also carries everyone else's tokens and admin.
// Files for seats that are gone are removed so a stale token cannot be picked up.
function writeMemberFiles(dir, url, entries) {
  const root = join(dir, 'members')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const keep = new Set()
  for (const { member_id, room_id, seat_id, web, mcp } of entries) {
    const folder = join(root, room_id)
    mkdirSync(folder, { recursive: true, mode: 0o700 })
    const file = join(folder, member_id + '.json')
    keep.add(file)
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify({ url, member_id, room_id, seat_id, web, mcp }, null, 2), { mode: 0o600 })
    renameSync(tmp, file)
  }
  for (const room of readdirSync(root)) {
    for (const name of readdirSync(join(root, room))) {
      const file = join(root, room, name)
      if (name.endsWith('.json') && !keep.has(file)) unlinkSync(file)
    }
  }
}

export function readMemberSession(file) {
  const saved = JSON.parse(readFileSync(file, 'utf8'))
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(saved.url)) throw new Error('仅允许本地服务。')
  return saved
}

export function sessionStore(dir, url) {
  const path = join(dir, 'sessions.json')
  let entries = existsSync(path) ? readSessions(dir).sessions : []
  const admin = secret()
  const identities = new Map()

  function refresh(seats) {
    const prior = new Map(entries.map(entry => [entry.seat_id, entry]))
    entries = seats.map(({ member_id, seat_id, room_id }) => {
      const saved = prior.get(seat_id)
      if (saved?.member_id === member_id && saved.room_id === room_id) return saved
      return { member_id, seat_id, room_id, web: secret(), mcp: secret() }
    })
    identities.clear()
    for (const seat of entries) {
      for (const mode of ['web', 'mcp']) {
        identities.set(seat[mode], { seat_id: seat.seat_id, mode })
      }
    }
    const tmp = path + '.tmp'
    writeFileSync(tmp, JSON.stringify({ url, sessions: entries, admin }, null, 2), { mode: 0o600 })
    renameSync(tmp, path)
    writeMemberFiles(dir, url, entries)
    writeFileSync(join(dir, 'entry.html'), entryPage(url, entries), { mode: 0o600 })
  }

  return {
    refresh,
    identify: token => identities.get(token),
    isAdmin: token => token === admin,
    token: (member, mode = 'web', room = 'r1') =>
      entries.find(s => s.room_id === room && s.member_id === member)?.[mode]
  }
}
