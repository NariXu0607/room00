const $ = id => document.getElementById(id)
const stream = $('stream')
const detail = $('detail')
const sheet = $('sheet')
const lightbox = $('lightbox')

function el(tag, cls, text) {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text) node.textContent = text
  return node
}

function icon(id) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  const use = document.createElementNS(ns, 'use')
  use.setAttribute('href', '#' + id)
  svg.setAttribute('aria-hidden', 'true')
  svg.append(use)
  return svg
}

// Keep read-only links out of HTTP requests, browser history and other tabs.
if (location.hash) {
  sessionStorage.setItem('seat', location.hash.slice(1))
  history.replaceState(null, '', location.pathname)
}
const [room_id, token] = (sessionStorage.getItem('seat') || '').split('/')
window.addEventListener('hashchange', () => location.reload())
const day = new Intl.DateTimeFormat('zh-CN', { month: 'long', day: 'numeric', weekday: 'short', timeZone: 'Asia/Shanghai' })
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Shanghai' })
let room, items = [], notes = [], saved, busy = false, stopped = false, requestId = 0
let focused

async function api(action, params = {}) {
  const response = await fetch('/api/' + action, {
    method: 'POST', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(10000),
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_id, ...params })
  })
  if (!response.ok) {
    if (response.status === 401 || (response.status === 403 && action !== 'image')) {
      deny(response.status === 401 ? '此座位已失效。重新入席后，请使用新的只读链接。' : '当前座位已暂停阅读。权限恢复后可重新连接。')
    }
    throw new Error('请求未完成')
  }
  if (stopped) throw new Error('会话已结束')
  return response.json()
}

function deny(text, retry = true) {
  stopped = true
  requestId++
  room = focused = saved = null
  items = notes = []
  sheet.close()
  lightbox.close()
  for (const node of [stream, detail, $('roster'), $('identity'), $('picture'), $('badge'), $('sheetContent'), $('caption')]) {
    node.replaceChildren()
  }
  gate(true)
  $('gate').querySelector('p').textContent = text
  $('gate').querySelector('button').hidden = !retry
}

function gate(visible) {
  $('gate').hidden = !visible
  for (const node of document.querySelectorAll('header, main, footer')) node.inert = visible
}

function avatar(user) {
  const node = el('span', 'avatar')
  node.dataset.who = user.member_id || user.sender_id
  node.append(el('i', '', user.glyph))
  return node
}

function header() {
  $('title').textContent = room.name
  $('roster').replaceChildren()
  for (const [role, label] of [['member', '在座'], ['spectator', '旁听']]) {
    const group = room.members.filter(m => m.role === role)
    $('roster').append(el('small', '', label))
    if (!group.length) $('roster').append(el('span', 'muted', '暂无'))
    for (const user of group) {
      const chip = el('span')
      chip.append(el('i', '', user.glyph), el('b', '', user.display_name))
      $('roster').append(chip)
    }
  }
  const count = notes.filter(n => !n.handled).length
  $('mentions').classList.toggle('unread', count > 0)
  $('badge').hidden = !count
  $('badge').textContent = String(count)
  $('identity').replaceChildren(avatar(room.self), el('b', '', room.self.display_name),
    icon('eye'), el('span', 'muted', room.self.role === 'spectator' ? '旁听 · 只读' : '只读'))
}

function showSheet(title) {
  $('sheetTitle').textContent = title
  $('sheetContent').replaceChildren()
  sheet.showModal()
  sheet.scrollTop = 0
  return $('sheetContent')
}

function people() {
  const list = showSheet(room.name)
  for (const [role, label] of [['member', '在座'], ['spectator', '旁听']]) {
    const group = room.members.filter(m => m.role === role)
    list.append(el('h3', '', label + ' · ' + group.length))
    for (const user of group) {
      const row = el('div', 'person')
      const name = el('p', '', user.display_name)
      name.append(el('small', '', user.member_id))
      row.append(avatar(user), name)
      if (room.self.member_id === user.member_id) row.append(el('span', 'muted', '我'))
      list.append(row)
    }
  }
}

function reminders() {
  if (notes.length === 1) return openMessage(notes[0].target_message_id, true)
  const list = showSheet('提到我')
  if (!notes.length) list.append(el('p', 'empty', '还没有人提到你'))
  for (const note of notes.toReversed()) {
    const item = items.find(m => m.message_id === note.target_message_id)
    if (!item) continue
    const button = el('button', 'notice')
    button.append(avatar(item), el('p', '', item.display_name + ' · ' + (item.text || '图片')),
      el('span', 'muted', '#' + item.seq + (note.handled ? ' 已处理' : '')))
    button.onclick = () => { sheet.close(); openMessage(item.message_id, true) }
    list.append(button)
  }
}

function media(item, mode = 'thumb') {
  const tiny = mode === 'tiny'
  const preview = mode === 'original'
  const frame = el(tiny || preview ? 'span' : 'button', 'media', '载入中…')
  frame.dataset.imageMessage = item.message_id
  if (!tiny && !preview) {
    frame.setAttribute('aria-label', `预览第 ${item.seq} 条图片`)
    frame.onclick = () => {
      $('caption').textContent = `#${item.seq}　${item.display_name} · ${item.text || '图片'}`
      $('picture').replaceChildren(media(item, 'original'))
      lightbox.showModal()
    }
  }
  async function load() {
    const target = { message_id: item.message_id, image_id: item.image_id, variant: preview ? 'original' : 'thumb' }
    try {
      const { ticket } = await api('image_ticket', target)
      const image = await api('image', { ...target, ticket })
      const img = new Image()
      img.alt = item.text || '第 ' + item.seq + ' 条图片'
      img.src = `data:${image.content_type};base64,${image.data}`
      await img.decode()
      if (!frame.isConnected || stopped) return
      frame.replaceChildren(img)
      if (mode === 'large') frame.append(icon('expand'))
    } catch {
      frame.textContent = preview ? '图片暂不可用，轻点重试' : '图片暂不可用'
      if (preview) frame.onclick = load
    }
  }
  load()
  return frame
}

function quote(item) {
  const button = el('button', 'quote')
  button.dataset.quote = item.message_id
  button.setAttribute('aria-label', '查看引用的第 ' + item.seq + ' 条')
  button.append(icon('back'))
  if (item.image_id) button.append(media(item, 'tiny'))
  button.append(el('span', '', `${item.display_name} · #${item.seq}　${item.text || '图片'}`))
  button.onclick = () => openMessage(item.message_id, false)
  return button
}

function messageText(item) {
  const p = el('p', 'bodyText')
  let rest = item.text
  const missing = []
  for (const id of item.mentions) {
    const name = room.members.find(u => u.member_id === id)?.display_name ?? id
    const tag = '@' + name
    const pos = rest.indexOf(tag)
    const label = el('mark', '', tag)
    label.title = id
    if (pos < 0) missing.push(label)
    else {
      p.append(rest.slice(0, pos), label)
      rest = rest.slice(pos + tag.length)
    }
  }
  p.append(rest)
  for (const label of missing) p.append(' ', label)
  return p
}

function article(item, { large = false, quoted = item.quoted } = {}) {
  const article = el('article')
  article.dataset.seq = item.seq
  article.dataset.message = item.message_id
  const body = el('div')
  const line = el('div', 'byline')
  const time = el('time', '', clock.format(new Date(item.created_at)))
  time.dateTime = item.created_at
  line.append(el('strong', '', item.display_name), time, el('span', 'seq', '#' + item.seq))
  body.append(line)
  if (quoted) body.append(quote(quoted))
  if (item.text || item.mentions.length) body.append(messageText(item))
  if (item.image_id) body.append(media(item, large ? 'large' : 'thumb'))
  article.append(avatar(item), body)
  return article
}

function marker(text) {
  const node = el('div', 'mark')
  const label = el('span', '', '上次读到 #' + room.cursor_seq)
  label.prepend(icon('bookmark'))
  node.append(label, text)
  return node
}

function drawList() {
  const content = document.createDocumentFragment()
  let date = ''
  for (const item of items) {
    const current = day.format(new Date(item.created_at))
    if (item.seq === room.cursor_seq + 1 && room.cursor_seq) content.append(marker(current))
    else if (date !== current) content.append(el('div', 'day', current))
    content.append(article(item))
    date = current
  }
  content.append(el('p', 'end', '已到最新消息'))
  stream.replaceChildren(content)
}

function jumpToBookmark() {
  stream.scrollTop = stream.querySelector('.mark')?.offsetTop ?? (room.cursor_seq ? stream.scrollHeight : 0)
  movement()
}

function movement() {
  const end = stream.scrollHeight - stream.scrollTop - stream.clientHeight < 12
  $('moveText').textContent = end ? '回到书签' : '去最新'
  $('move').classList.toggle('up', end)
}

function position() {
  const top = stream.getBoundingClientRect().top
  const first = Array.from(stream.querySelectorAll('article')).find(row => row.getBoundingClientRect().bottom > top + 14)
  return { y: stream.scrollTop, seq: first?.dataset.seq }
}

function replies() {
  const list = $('replies')
  if (!list || !focused) return
  const children = items.filter(item => item.reply_to === focused)
  if (!children.length) return
  list.replaceChildren(el('h3', 'kicker', '回复 · ' + children.length))
  for (const child of children) list.append(article(child, { quoted: null }))
}

async function openMessage(id, mentioned) {
  const request = ++requestId
  try {
    const { message, quoted } = await api('message', { message_id: id })
    if (request !== requestId || stopped) return
    saved ??= position()
    focused = id
    const kicker = el('h2', 'kicker', (mentioned ? '提到我' : '原消息') + '　·　' + day.format(new Date(message.created_at)))
    kicker.prepend(icon(mentioned ? 'at' : 'back'))
    detail.replaceChildren(kicker, article(message, { large: true }))
    if (quoted) {
      const box = el('section', 'source')
      const title = el('h3', 'kicker', '引用的消息')
      title.prepend(icon('back'))
      box.append(title, article(quoted, { large: true }))
      detail.append(box)
    }
    const thread = el('section')
    thread.id = 'replies'
    detail.append(thread)
    replies()
    stream.inert = true
    detail.hidden = false
    $('status').hidden = true
    $('return').hidden = false
    $('position').textContent = saved.seq ? `第 ${saved.seq} 条` : ''
    detail.scrollTop = 0
    detail.focus({ preventScroll: true })
  } catch {
    if (!stopped) $('network').hidden = false
  }
}

function back() {
  requestId++
  focused = null
  detail.hidden = true
  detail.replaceChildren()
  $('return').hidden = true
  $('status').hidden = false
  stream.inert = false
  stream.scrollTop = saved.y
  saved = null
  stream.focus({ preventScroll: true })
  movement()
}

// The test room is small. Page the history into one stable, scrollable list.
// The reader's bookmark is never inferred from visibility or navigation.
async function refresh() {
  if (busy || stopped || document.hidden) return
  busy = true
  try {
    const [next, { notifications }] = await Promise.all([api('room'), api('notifications')])
    const first = !room
    const changed = !first && room.self.seat_epoch !== next.self.seat_epoch
    const replace = first || changed || room.cursor_seq !== next.cursor_seq
    const redraw = replace || next.last_seq !== items.at(-1)?.seq
    const updatePeople = first || JSON.stringify(room.members) !== JSON.stringify(next.members)
    const updateHeader = updatePeople || JSON.stringify(notes) !== JSON.stringify(notifications)
    const list = replace ? [] : items.slice()
    while ((list.at(-1)?.seq ?? 0) < next.last_seq) {
      const page = await api('messages', { after_seq: list.at(-1)?.seq ?? 0, limit: 100 })
      if (!page.messages.length) throw new Error('消息暂未同步')
      list.push(...page.messages)
    }
    if (stopped) return
    if (changed) {
      lightbox.close()
      if (saved) back()
    }
    room = next
    notes = notifications
    items = list
    $('network').hidden = true
    if (first) gate(false)
    if (updateHeader) header()
    if (updatePeople && sheet.open) sheet.close()
    if (redraw) {
      const y = stream.scrollTop
      drawList()
      if (first) jumpToBookmark()
      else stream.scrollTop = y
      if (focused) replies()
      movement()
    }
  } catch {
    if (!stopped) {
      if (room) $('network').hidden = false
      else $('gate').querySelector('p').textContent = '等待本地服务恢复连接…'
    }
  } finally {
    busy = false
  }
}

for (const button of document.querySelectorAll('.close')) button.onclick = () => button.closest('dialog').close()
lightbox.onclose = () => $('picture').replaceChildren()
sheet.onclick = e => { if (e.target === sheet) sheet.close() }
$('gate').querySelector('button').onclick = () => location.reload()
$('people').onclick = $('roster').onclick = $('identity').onclick = people
$('mentions').onclick = reminders
$('return').onclick = back
$('move').onclick = () => {
  if ($('move').classList.contains('up')) jumpToBookmark()
  else stream.scrollTop = stream.scrollHeight
}
stream.addEventListener('scroll', movement, { passive: true })
window.addEventListener('keydown', event => {
  if (event.key === 'Escape' && saved && !sheet.open && !lightbox.open) back()
})
window.addEventListener('pageshow', event => { if (event.persisted) location.reload() })
document.addEventListener('visibilitychange', refresh)
if (room_id && token) {
  refresh()
  setInterval(refresh, 2000)
} else {
  deny('请使用启动终端中的个人只读链接打开房间。', false)
}
