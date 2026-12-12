import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { localSession } from '../src/local.mjs'
import fixture from '../room.json' with { type: 'json' }
import { withMcp } from './mcp-client.mjs'

const { send_input, expected, room_id } = fixture
const session = localSession('dragon')
const report = await withMcp(session, async ({ call, trace }) => {
  async function read(name, input = {}) {
    const result = await call(name, { room_id, ...input })
    if (result.isError) throw new Error(name + ' ' + result.content[0].text)
    return result.structuredContent
  }
  const before = await read('messages', { limit: 1 })
  if (before.cursor_seq !== expected.unaffected_cursor_seq || ![89, 90].includes(before.last_seq)) {
    throw new Error('演示需要初始书签 8 和样例会话。请先使用重置命令恢复样例。')
  }
  if (before.last_seq === 90) {
    const [existing] = (await read('messages', { after_seq: 89 })).messages
    assert.equal(existing.sender_id, expected.sender_id)
    assert.equal(existing.reply_to, send_input.reply_to)
    assert.equal(existing.text, send_input.text)
  }
  const { notifications } = await read('notifications')
  const notification = notifications.find(n => n.notification_id === 'n013')
  const { message: mention, quoted } = await read('message', { message_id: notification.target_message_id })
  const jump = [mention.message_id, quoted.message_id]
  assert.deepEqual(jump, expected.jump)
  const image = await call('image', { room_id, message_id: quoted.message_id, image_id: quoted.image_id })
  assert.equal(image.content[0].type, 'image')
  const sha256 = createHash('sha256').update(image.content[0].data, 'base64').digest('hex')
  assert.equal(sha256, fixture.images.find(i => i.image_id === quoted.image_id).sha256)

  const { message: reply } = await read('send', send_input)
  const { message: retry } = await read('send', send_input)
  assert.equal(reply.sender_id, expected.sender_id)
  assert.equal(reply.reply_to, expected.reply_to)
  assert.equal(reply.seq, expected.seq)
  assert.equal(retry.message_id, reply.message_id)
  const after = await read('messages', { limit: 1 })
  const resume = after.messages[0]
  assert.equal(after.last_seq, expected.seq)
  assert.equal(after.cursor_seq, expected.unaffected_cursor_seq)
  assert.equal(resume.seq, expected.resume_seq)

  return {
    fixture_id: fixture.fixture_id,
    summary: { jump, sha256, reply, retry_id: retry.message_id, last_seq: after.last_seq,
      cursor_seq: after.cursor_seq, resume_seq: resume.seq, resume_text: resume.text },
    trace
  }
})
if (process.argv.includes('--record')) {
  const json = JSON.stringify(report, null, 2)
  assert.ok(!json.includes(session.token) && !json.includes('"ticket"'))
  const dir = new URL('../evidence/', import.meta.url)
  mkdirSync(dir, { recursive: true })
  writeFileSync(new URL('mcp.json', dir), json + '\n')
}
console.log(JSON.stringify(report.summary, null, 2))
