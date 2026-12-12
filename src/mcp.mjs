import { createInterface } from 'node:readline'

// 每个 stdio 进程只使用启动时的一个本地会话。工具参数不选择调用者、地址或接口。
const { ROOM_URL: origin, ROOM_TOKEN: token } = process.env
if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || !token) {
  console.error('请配置本地 ROOM_URL 和 ROOM_TOKEN')
  process.exit(1)
}

const id = { type: 'string', pattern: '^[A-Za-z0-9_.:-]{1,128}$' }
const nullableId = { ...id, type: ['string', 'null'] }
const seq = { type: 'integer', minimum: 0 }
function tool(name, description, properties = {}, required = [], readOnlyHint = true) {
  return {
    name, description, annotations: { readOnlyHint, openWorldHint: false },
    inputSchema: {
      type: 'object', properties: { room_id: id, ...properties },
      required: ['room_id', ...required], additionalProperties: false
    }
  }
}
const tools = [
  tool('room', '查看房名、当前名单、自己的座位和顺读进度。'),
  tool('messages', '按顺序读取消息。省略 after_seq 时从自己书签的下一条开始。读取不会移动书签。', {
    after_seq: seq, limit: { type: 'integer', minimum: 1, maximum: 100, default: 30 }
  }),
  tool('message', '按消息 ID 读取原文与其直接引用的准确消息。', { message_id: id }, ['message_id']),
  tool('image', '取指定消息的图片或缩略图。即使图片相同，也必须使用对应的消息 ID。', {
    message_id: id, image_id: id, variant: { type: 'string', enum: ['original', 'thumb'], default: 'original' }
  }, ['message_id', 'image_id']),
  tool('notifications', '查看当前座位收到的提醒。'),
  tool('handle_notification', '将自己的提醒标为已处理，书签不变。', { notification_id: id }, ['notification_id'], false),
  tool('send_status', '只读查询自己在本房的发送记录。not_found 仅表示暂未查到，不自动重发。', { client_message_id: id }, ['client_message_id']),
  tool('send', '发送文字或本房间图片，可引用消息和按成员 ID 提及。重试时使用同一 client_message_id。', {
    client_message_id: id, text: { type: 'string', maxLength: 4096 }, image_id: nullableId,
    reply_to: nullableId, mentions: { type: 'array', items: id, uniqueItems: true }
  }, ['client_message_id'], false),
  tool('confirm', '仅在明确顺读确认时，将本人在本房的书签推进至指定消息序号。', { seq }, ['seq'], false)
]

async function post(action, args) {
  const response = await fetch(origin + '/api/' + action, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify(args)
  })
  const data = await response.json()
  return response.ok ? data : { error: data.error || 'REQUEST_FAILED' }
}

function failure(code) {
  return { isError: true, content: [{ type: 'text', text: code }] }
}

async function invoke({ name, arguments: args }) {
  const schema = tools.find(tool => tool.name === name)?.inputSchema
  if (!schema || !args || typeof args !== 'object' || Array.isArray(args)
    || schema.required.some(key => !Object.hasOwn(args, key))
    || Object.keys(args).some(key => !Object.hasOwn(schema.properties, key))) {
    return failure('INVALID_ARGUMENTS')
  }
  try {
    if (name === 'image') {
      const target = { variant: 'original', ...args }
      const grant = await post('image_ticket', target)
      if (grant.error) return failure(grant.error)
      const image = await post('image', { ...target, ticket: grant.ticket })
      if (image.error) return failure(image.error)
      return { content: [{ type: 'image', mimeType: image.content_type, data: image.data }] }
    }
    const result = await post(name, args)
    if (result.error) return failure(result.error)
    return { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result }
  } catch {
    return failure('LOCAL_SERVICE_UNAVAILABLE')
  }
}

const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
let initialized = false
async function handle(line) {
  let packet
  try { packet = JSON.parse(line) } catch {
    return { id: null, error: { code: -32700, message: 'Parse error' } }
  }
  if (packet?.jsonrpc !== '2.0' || typeof packet.method !== 'string'
    || (packet.id !== undefined && typeof packet.id !== 'string' && !Number.isSafeInteger(packet.id))) {
    return { id: null, error: { code: -32600, message: 'Invalid Request' } }
  }
  const { id, method, params } = packet
  if (id === undefined) return // 通知没有响应
  if (method === 'ping') return { id, result: {} }
  if (method === 'initialize') {
    initialized = true
    return {
      id, result: {
        protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'room00-local', version: '1.0.0' }
      }
    }
  }
  if (!initialized) return { id, error: { code: -32002, message: 'Server not initialized' } }
  if (method === 'tools/list') return { id, result: { tools } }
  if (method === 'tools/call') return { id, result: await invoke(params ?? {}) }
  return { id, error: { code: -32601, message: 'Method not found' } }
}

for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
  const response = await handle(line)
  if (response) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...response }) + '\n')
}
