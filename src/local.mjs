import { existsSync, mkdirSync, renameSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { start, fixtureDir } from './server.mjs'
import { createDomain } from './domain.mjs'
import { lockDirectory, readMemberSession, readSessions } from './sessions.mjs'

const dir = resolve(process.env.ROOM_DIR || join(fixtureDir, '.local'))

function credentials() {
  if (!existsSync(join(dir, 'sessions.json'))) throw new Error('请先运行 npm start。')
  const saved = readSessions(dir)
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(saved.url)) throw new Error('仅允许本地服务。')
  return saved
}

// A member's own process reads only its own credential file. ROOM_SESSION_FILE lets
// it run where sessions.json is not readable at all (another account or container).
export function localSession(member, room = 'r1') {
  const own = process.env.ROOM_SESSION_FILE || join(dir, 'members', room, member + '.json')
  if (existsSync(own)) {
    const saved = readMemberSession(own)
    if (saved.member_id !== member || saved.room_id !== room) throw new Error('凭据文件不属于该成员。')
    return { url: saved.url, token: saved.mcp }
  }
  const { url, sessions } = credentials()
  const seat = sessions.find(s => s.member_id === member && s.room_id === room)
  if (!seat) throw new Error('该成员尚未入席。')
  return { url, token: seat.mcp }
}

function links() {
  const { url, sessions } = credentials()
  console.log('以下只读链接仅供本机测试，请勿转发。')
  for (const s of sessions) {
    if (s.room_id === 'r1' && ['dragon', 'twin', 'guest'].includes(s.member_id)) {
      console.log(`${s.member_id}  ${url}/#${s.room_id}/${s.web}`)
    }
  }
}

function reset() {
  const unlock = lockDirectory(dir)
  try {
    // Import and verify the fixture in a fresh directory before replacing any local state.
    const staging = join(dir, 'reset-' + Date.now())
    mkdirSync(staging)
    createDomain({ dir: staging, fixtureDir })
    const state = join(dir, 'room-state.json')
    const sessions = join(dir, 'sessions.json')
    const entry = join(dir, 'entry.html')
    if (existsSync(state)) renameSync(state, join(staging, 'previous-state.json'))
    if (existsSync(sessions)) renameSync(sessions, join(staging, 'previous-sessions.json'))
    if (existsSync(entry)) renameSync(entry, join(staging, 'previous-entry.html'))
    renameSync(join(staging, 'room-state.json'), state)
    console.log('已恢复初始 89 条消息，旧链接作废。旧数据如有则保存在', staging)
  } finally {
    unlock()
  }
}

async function main([command = 'start', arg, room]) {
  if (command === 'start') {
    const fixed = process.env.ROOM_NOW ? Date.parse(process.env.ROOM_NOW) : undefined
    if (Number.isNaN(fixed)) throw new Error('ROOM_NOW 需要 ISO 日期。')
    const app = await start({ dir, port: Number(process.env.ROOM_PORT ?? 4317),
      now: fixed === undefined ? undefined : () => fixed })
    const control = createInterface({ input: process.stdin })
    const stop = async () => {
      control.close()
      await app.close()
    }
    control.on('line', line => { if (line.trim() === 'stop') void stop() })
    process.once('SIGINT', stop)
    process.once('SIGTERM', stop)
    app.closed.then(() => control.close())
    console.log('小客厅 · 本地测试', app.url)
    console.log('在浏览器打开本机入口', join(dir, 'entry.html'))
    links()
    console.log('READY')
    return
  }
  if (command === 'reset') return reset()
  if (command === 'links') return links()
  if (command === 'bell-stdio') {
    const { stdioBridge } = await import('./bell-stdio.mjs')
    const room_id = room || 'r1'
    return stdioBridge({ ...localSession(arg || 'dragon', room_id), room_id })
  }
  if (command === 'bell') {
    const { inbox, runBridge } = await import('./bridge.mjs')
    const room_id = room || 'r1'
    const print = frame => console.log(JSON.stringify(frame))
    await runBridge({ ...localSession(arg || 'dragon', room_id), room_id,
      ready: () => print({ type: 'ready', room_id }),
      receive: inbox(dir, event => print({ type: 'wake', ...event }),
        { room_id, member_id: arg || 'dragon' }) })
    return
  }
  if (command === 'mcp') {
    const { url, token } = localSession(arg || 'dragon', room)
    process.env.ROOM_URL = url
    process.env.ROOM_TOKEN = token
    await import('./mcp.mjs')
    return
  }
  if (['join', 'leave', 'change', 'stop'].includes(command)) {
    const { url, admin } = credentials()
    const response = await fetch(url + '/local/' + command, {
      method: 'POST', redirect: 'error',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + admin },
      body: arg || '{}'
    })
    const result = await response.json()
    if (!response.ok) throw new Error(result.error)
    console.log(JSON.stringify(result))
    if (command === 'join') {
      const seat = credentials().sessions.find(s => s.seat_id === result.seat_id)
      console.log(`${url}/#${seat.room_id}/${seat.web}`)
    }
    return
  }
  throw new Error('可用命令 start | stop | links | reset | join | leave | change | mcp | bell | bell-stdio')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.cause?.code === 'ECONNREFUSED' ? '服务未启动，请先运行 npm start。' : error.message)
    process.exitCode = 1
  })
}
