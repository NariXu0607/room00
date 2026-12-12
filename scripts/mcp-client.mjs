import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'

// 单次本地验收会话。请求串行发出，只记录 stdio 上的 JSON-RPC 包。
export async function withMcp({ url, token }, run) {
  const entry = fileURLToPath(new URL('../src/mcp.mjs', import.meta.url))
  const child = spawn(process.execPath, [entry], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, ROOM_URL: url, ROOM_TOKEN: token },
    timeout: 60_000
  })
  await once(child, 'spawn')
  const exit = once(child, 'close')
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const reader = lines[Symbol.asyncIterator]()
  const trace = []
  let id = 0
  function write(packet) {
    trace.push({ request: packet })
    child.stdin.write(JSON.stringify(packet) + '\n')
  }
  async function request(method, params = {}) {
    const requestId = ++id
    write({ jsonrpc: '2.0', id: requestId, method, params })
    const { done, value } = await reader.next()
    if (done) throw new Error('MCP 子进程提前结束')
    const packet = JSON.parse(value)
    if (packet.jsonrpc !== '2.0' || packet.id !== requestId) throw new Error('MCP 响应编号不匹配')
    trace.at(-1).response = packet
    if (packet.error) throw new Error(JSON.stringify(packet.error))
    return packet.result
  }
  try {
    await request('initialize', {
      protocolVersion: '2025-11-25', capabilities: {},
      clientInfo: { name: 'room00-local-test', version: '1.0.0' }
    })
    write({ jsonrpc: '2.0', method: 'notifications/initialized' })
    const { tools } = await request('tools/list')
    const call = (name, args) => request('tools/call', { name, arguments: args })
    return await run({ call, tools, trace })
  } finally {
    child.stdin.end()
    await exit
  }
}
