import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { start, fixtureDir } from '../src/server.mjs'
import { readSessions } from '../src/sessions.mjs'
import { withMcp } from './mcp-client.mjs'
import fixture from '../room.json' with { type: 'json' }

const chrome = process.env.ROOM_CHROME
const viewport = { width: 390, height: 844 }
const evidence = join(fixtureDir, 'evidence')
mkdirSync(evidence, { recursive: true })
const dir = mkdtempSync(join(fixtureDir, '.tmp-browser-'))
let app, browser
const startRoom = time => start({ dir, port: 0, now: () => Date.parse(time) })
const results = { viewport, engine: 'Chromium 手机视口模拟', checks: [] }
const errors = []
function check(text) {
  results.checks.push(text)
  console.log('✓', text)
}
async function admin(action, args) {
  const response = await fetch(app.url + '/local/' + action, {
    method: 'POST', headers: { Authorization: 'Bearer ' + readSessions(dir).admin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ room_id: 'r1', ...args })
  })
  assert.equal(response.status, 200)
}
async function openSeat(page, member = 'dragon') {
  await page.goto(app.url + '/#r1/' + app.token(member))
  await page.waitForSelector('#gate', { state: 'hidden' })
  assert.equal(page.url(), app.url + '/')
}
const row9 = '#stream article[data-seq="9"]'
async function top(page, selector = row9) {
  return (await page.locator(selector).boundingBox()).y
}
const shot = async (page, name) => {
  await page.screenshot({ path: join(evidence, name + '.png'), scale: 'css', animations: 'disabled' })
}
async function fits(page, selector) {
  const size = await page.locator(selector).evaluate(el => [el.clientWidth, el.scrollWidth])
  assert.equal(...size, selector + ' 不应横向溢出')
}

async function fitsScreen(page) {
  await fits(page, '#shell')
  for (const selector of ['header', 'main', 'footer']) {
    const box = await page.locator(selector).boundingBox()
    assert.ok(box.x >= 0 && box.x + box.width <= page.viewportSize().width, selector + ' 不应超出屏幕')
  }
}

async function assertAvatar(container, id, glyph) {
  const avatar = container.locator(`.inlineAvatar[data-who="${id}"]`)
  await avatar.waitFor({ state: 'visible' })
  const content = await avatar.evaluate(node => getComputedStyle(node, '::before').content)
  assert.ok(content.includes(glyph), `${id} 的头像应为 ${glyph}`)
}

async function assertBookmark(page, seq = 8) {
  const response = await page.request.post(app.url + '/api/room', {
    headers: { Authorization: 'Bearer ' + app.token('dragon', 'web') },
    data: { room_id: 'r1' }
  })
  assert.equal(response.status(), 200)
  assert.equal((await response.json()).cursor_seq, seq)
}

const quote13 = '#stream [data-seq="13"] .quote'
async function assertFocus(page, selector) {
  assert.equal(await page.locator(selector).evaluate(el => el === document.activeElement), true,
    '键盘焦点应在 ' + selector)
}

async function checkKeyboard(page) {
  await page.focus(quote13)
  await page.keyboard.press('Tab')
  await assertFocus(page, '#identity')
  await page.keyboard.press('Shift+Tab')
  await assertFocus(page, quote13)
  const y = await top(page, quote13)
  await page.keyboard.press('Enter')
  await page.waitForSelector('#detail > article[data-seq="12"]')
  await page.keyboard.press('Escape')
  await assertFocus(page, quote13)
  assert.equal(await top(page, quote13), y)
  await page.keyboard.press('Tab')
  await assertFocus(page, '#identity')
  check('Esc 立即回到第 13 条的引用按钮，下一次 Tab 仍到当前身份')
}

async function checkReturn(page) {
  // Scroll beyond the bookmark, with the top of the message partly clipped.
  const selector = '#stream [data-seq="18"]'
  const scroll = await page.locator(selector).evaluate(row => {
    const stream = row.parentElement
    stream.scrollTop += row.getBoundingClientRect().top - stream.getBoundingClientRect().top + 12
    return stream.scrollTop
  })
  const y = await top(page, selector)
  const item = fixture.messages[17]
  await page.tap('#mentions')
  await page.waitForSelector('#returnPreview .author')
  assert.equal(await page.innerText('#position'), '第 18 条')
  assert.equal(await page.innerText('#returnPreview .snippet'), item.text)
  assert.match(await page.locator('#return').ariaSnapshot(), new RegExp(item.sender_id))
  await page.tap('#mentions')
  await page.waitForSelector('#detail .source img')
  await page.tap('#return')
  await assertFocus(page, '#mentions')
  assert.equal(await top(page, selector), y)
  assert.equal(await page.locator('#stream').evaluate(node => node.scrollTop), scroll)
  await assertBookmark(page)
  check('从半露的第 18 条打开并重访提醒，返回预览、相对位置、滚动量和原书签均正确')
}

async function checkNames(context) {
  // Use messages sent via MCP, including two identical names in reverse roster order.
  const [a, b, c] = await withMcp({ url: app.url, token: app.token('cat', 'mcp') }, async ({ call }) => {
    const send = async (client_message_id, reply_to, mentions, text) => {
      const response = await call('send', { room_id: 'r1', client_message_id, reply_to, mentions, text })
      return response.structuredContent.message
    }
    return [
      await send('both', 'm005', ['twin', 'dragon'], '@龙 @龙 轮到你们了。'),
      await send('second', 'm008', ['twin'], '@龙 再来一桌？'),
      await send('plain', 'm013', [], '这句 @龙 只是文字。')
    ]
  })
  const page = await context.newPage()
  await openSeat(page)
  await page.tap('#move')
  const row = item => page.locator(`#stream article[data-message="${item.message_id}"]`)
  const tags = row(a).locator('.bodyText mark')
  assert.equal(await tags.count(), 2)
  for (const [i, id, glyph] of [[0, 'twin', '🐳'], [1, 'dragon', '🐉']]) {
    await assertAvatar(tags.nth(i), id, glyph)
    assert.equal(await tags.nth(i).getByRole('img', { name: '成员 ' + id }).count(), 1)
  }
  assert.equal(await row(a).locator('.bodyText').innerText(), a.text)
  assert.equal(await row(c).locator('.bodyText mark').count(), 0)
  check('同句两位龙按提及顺序显示不同头像和读屏身份，纯文本 @龙 保持原样')

  for (const [message, seq, id, glyph] of [[a, 5, 'twin', '🐳'], [b, 8, 'dragon', '🐉']]) {
    const card = row(message).getByRole('button', { name: new RegExp(`查看引用的第 ${seq} 条.*${id}`) })
    await assertAvatar(card, id, glyph)
    assert.equal(await card.locator('.author').innerText(), '龙')
    await card.tap()
    await page.waitForSelector(`#detail > article[data-seq="${seq}"]`)
    await page.tap('#return')
  }
  await assertAvatar(row(c).locator('.quote .snippet'), 'dragon', '🐉')
  assert.match(await row(c).locator('.quote').ariaSnapshot(), /提到成员 dragon/)
  await fitsScreen(page)
  await shot(page, 'names')
  check('两张龙的引用卡片分别标出原作者并跳到正确消息，引用原话内的 @ 也可辨识')
  await page.setViewportSize({ width: 320, height: 680 })
  await fits(page, '#stream')
  await row(b).locator('.quote').tap()
  await fits(page, '#return')
  await fits(page, '#detail')
  await fitsScreen(page)
  await page.tap('#return')
  await assertBookmark(page)
  check('320px 窄屏引用和返回按钮没有横向溢出，跳转后顺读游标仍为 8')
  await checkPreviews(page)

  // Both #90 and c quote #13. A full rebuild must find the right owner.
  const origin = `#stream [data-message="${c.message_id}"] .quote`
  await page.click(origin)
  await page.waitForSelector('#detail > article[data-message="m013"]')
  await withMcp({ url: app.url, token: app.token('dragon', 'mcp') }, async ({ call }) => {
    await call('confirm', { room_id: 'r1', seq: 9 })
  })
  await page.locator('#stream .mark').filter({ hasText: '上次读到 #9' }).waitFor({ state: 'attached' })
  await page.keyboard.press('Escape')
  await assertFocus(page, origin)
  await assertBookmark(page, 9)
  check('详情打开期间由 MCP 更新书签，返回仍能区分引用同一消息的两个按钮')
  await page.close()
}

async function checkPreviews(page) {
  const prefix = '一二三四五六七八九十'.repeat(2) + '起\n点'
  const family = '👨‍👩‍👧‍👧'
  const [long, image] = await withMcp({ url: app.url, token: app.token('twin', 'mcp') }, async ({ call }) => {
    const send = async (client_message_id, fields) => {
      const result = await call('send', { room_id: 'r1', client_message_id, ...fields })
      return result.structuredContent.message
    }
    const long = await send('long-preview', { text: prefix + family + '后续的文字'.repeat(12) })
    const image = await send('image-only', { image_id: 'img00' })
    // Leave enough history below both messages to place either at the very top.
    const tail = await send('tail', { text: '下一行\n'.repeat(32) })
    await page.waitForSelector(`#stream [data-seq="${tail.seq}"]`, { state: 'attached' })
    return [long, image]
  })
  for (const [item, excerpt] of [[long, prefix.replace('\n', ' ') + family + '…'], [image, '图片']]) {
    const selector = `#stream [data-seq="${item.seq}"]`
    await page.locator(selector).evaluate(el => el.scrollIntoView({ block: 'start' }))
    const y = await top(page, selector)
    await page.tap('#mentions')
    await page.locator('.notice').filter({ hasText: '#13' }).tap()
    await page.waitForSelector('#returnPreview .snippet')
    assert.equal(await page.innerText('#returnPreview .snippet'), excerpt)
    assert.match(await page.locator('#return').ariaSnapshot(), /龙（twin）/)
    await assertAvatar(page.locator('#returnPreview'), 'twin', '🐳')
    await fitsScreen(page)
    await fits(page, '#return')
    if (item === long) {
      await shot(page, 'preview-320')
      await page.setViewportSize(viewport)
    }
    await page.tap('#return')
    await assertFocus(page, '#mentions')
    assert.ok(Math.abs((await top(page, selector)) - y) < 1)
  }
  await assertBookmark(page)
  check('长预览折叠换行并保留完整组合表情，纯图有占位，变更屏宽后仍回原消息')
}

try {
  app = await startRoom('2026-12-01T21:07:00+08:00')
  browser = await chromium.launch({
    headless: true,
    ...(chrome && existsSync(chrome) && { executablePath: chrome }),
    args: ['--disable-background-networking', '--no-first-run']
  })
  const context = await browser.newContext({
    viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2,
    locale: 'zh-CN', timezoneId: 'Asia/Shanghai'
  })
  context.on('page', page => {
    page.setDefaultTimeout(9000)
    page.on('pageerror', e => errors.push(e.message))
  })
  const entry = await context.newPage()
  await entry.goto(pathToFileURL(join(dir, 'entry.html')).href)
  assert.equal(await entry.locator('a').count(), 3)
  const [page] = await Promise.all([context.waitForEvent('page'), entry.locator('a').filter({ hasText: 'dragon' }).click()])
  await page.waitForSelector('#gate', { state: 'hidden' })
  await page.waitForSelector('#stream [data-seq="9"]')
  assert.equal(page.url(), app.url + '/')
  await entry.close()
  check('本机入口以独立标签页打开龙的只读会话，地址栏不保留凭据')
  let unblock
  const slow = new Promise(resolve => { unblock = resolve })
  await page.route('**/api/image', async route => {
    if (route.request().postDataJSON().variant === 'thumb') await slow
    await route.continue()
  })
  await page.reload()
  await page.waitForSelector('#gate', { state: 'hidden' })
  const before = await top(page)
  const slowRow = await top(page, '#stream [data-seq="13"]')
  assert.ok(before >= 90 && before < 180)
  await fits(page, '#stream')
  await fits(page, '#roster')
  assert.match(await page.innerText('#roster'), /旁听/)
  assert.equal(await page.innerText('#badge'), '1')
  assert.equal(await page.locator('#stream .media img').count(), 0)
  await shot(page, 'slow')
  check('390px 列表从第 9 条开始，同屏展示在座和旁听，弱网预留图位')

  await page.click('#mentions')
  const source = page.locator('#detail .source')
  assert.equal(await page.innerText('#detail > article .bodyText'), fixture.messages[12].text)
  await assertAvatar(page.locator('#detail > article mark'), 'dragon', '🐉')
  await assertAvatar(page.locator('#returnPreview'), 'wolf', '🐺')
  assert.equal(await page.innerText('#returnPreview .author'), '狼')
  assert.equal(await page.innerText('#returnPreview .snippet'), fixture.messages[8].text)
  assert.match(await page.locator('#return').ariaSnapshot(), /回到刚才，第 9 条，狼（wolf）.*第一桌开了/)
  check('第 13 条保留原文并标出被提及的龙，返回按钮可读出第 9 条的作者与短预览')
  assert.equal(await source.locator('article').getAttribute('data-message'), 'm012')
  assert.equal(await source.locator('.media').getAttribute('data-image-message'), 'm012')
  await page.click('#return')
  const returned = await top(page)
  assert.equal(returned, before)
  unblock()
  await page.waitForSelector('#stream [data-seq="12"] img')
  await page.waitForSelector('#stream [data-seq="11"] img')
  await page.waitForSelector('#stream .quote img')
  const afterLoad = await top(page)
  assert.equal(afterLoad, before)
  assert.equal(await top(page, '#stream [data-seq="13"]'), slowRow)
  await shot(page, 'list')
  check('两张相同图片延迟到达，返回后第 9 条和第 13 条纵坐标不变')
  await checkKeyboard(page)
  await page.click('#stream [data-quote="m012"]')
  await page.waitForSelector('#detail > article[data-message="m012"] img')
  await shot(page, 'quote')
  await page.click('#mentions')
  await page.waitForSelector('#detail > article[data-message="m013"]')
  await page.click('#return')
  await assertFocus(page, quote13)
  check('引用详情中再开提醒，点击返回仍回到第一次跳转的按钮')
  await page.click('#mentions')
  await page.waitForSelector('#detail .source img')
  await fits(page, '#detail')
  await shot(page, 'mention')
  await page.click('#detail .source .media')
  await page.waitForSelector('#picture img')
  assert.match(await page.innerText('#caption'), /#12.*第二张/)
  await shot(page, 'preview')
  await page.click('#lightbox .close')
  check('点击引用和提醒均定位至 m012，预览原图显示 #12')
  await withMcp({ url: app.url, token: app.token('dragon', 'mcp') }, async ({ call }) => {
    const response = await call('send', fixture.send_input)
    assert.equal(response.structuredContent.message.seq, 90)
  })
  await page.waitForSelector('#replies [data-seq="90"]')
  assert.equal(await page.innerText('#replies h3'), '回复 · 1')
  assert.equal(await page.locator('#stream [data-seq="89"] + [data-seq="90"]').count(), 1)
  await shot(page, 'reply')
  await page.click('#return')
  const afterReply = await top(page)
  assert.equal(afterReply, before)
  await shot(page, 'return')
  check('查看提醒期间，龙的 MCP 发出第 90 条，网页收到回复，回到刚才仍是第 9 条')

  await page.click('#move')
  await page.waitForSelector('#move.up')
  await page.click('#stream [data-quote="m013"]')
  await page.waitForSelector('#detail .source [data-message="m012"]')
  await page.click('#return')
  await assertFocus(page, '#stream [data-seq="90"] .quote')
  assert.ok(await page.locator('#stream [data-seq="90"]').evaluate(el => el.getBoundingClientRect().bottom <= innerHeight))
  await page.click('#move')
  assert.equal(await top(page), before)
  await page.reload()
  await page.waitForSelector('#gate', { state: 'hidden' })
  assert.equal(await top(page), before)
  check('去最新、引用跳转、返回、回到书签和刷新均保留对应位置')
  await checkReturn(page)
  await page.close()
  await app.close()
  app = await startRoom('2026-12-02T09:07:00+08:00')
  const resumed = await context.newPage()
  await openSeat(resumed)
  await resumed.waitForSelector('#stream [data-seq="12"] img')
  const restart = await top(resumed)
  assert.equal(restart, before)
  assert.equal(await resumed.locator('#stream [data-seq="90"]').count(), 1)
  results.row9_y_css_px = { before, returned, afterLoad, afterReply, restart }
  check('隔夜重开，只有一条 #90，#9 位置与关页前一致')

  const guest = await context.newPage()
  await openSeat(guest, 'guest')
  assert.match(await guest.innerText('#identity'), /旁听/)
  await guest.click('#mentions')
  await guest.waitForSelector('#sheetContent .empty')
  await guest.click('#sheet .close')
  await shot(guest, 'guest')
  await openSeat(guest, 'twin')
  await guest.click('#mentions')
  await guest.waitForSelector('#sheetContent .empty')
  await guest.close()
  check('独立旁听与同名龙均看不到 dragon 的提醒')

  await resumed.waitForFunction(() => [...document.querySelectorAll('#stream .media')].every(el => el.querySelector('img')))
  await resumed.focus(quote13)
  const oldQuote = await resumed.locator(quote13).elementHandle()
  const imageRequests = []
  const trackImages = request => {
    const path = new URL(request.url()).pathname
    if (path === '/api/image_ticket' || path === '/api/image') imageRequests.push(path)
  }
  resumed.on('request', trackImages)
  const display_name = '特别长的中文昵称'.repeat(10)
  await admin('join', { member_id: 'visitor', display_name, glyph: '🍐' })
  await withMcp({ url: app.url, token: readSessions(dir).sessions.find(s => s.member_id === 'visitor').mcp },
    async ({ call }) => {
      const result = await call('send', { room_id: 'r1', client_message_id: 'long', text: '晚安。' })
      assert.equal(result.structuredContent.message.seq, 91)
    })
  await resumed.waitForSelector('#stream [data-seq="91"]', { state: 'attached' })
  resumed.off('request', trackImages)
  assert.ok(await oldQuote.evaluate(el => el === document.activeElement))
  assert.deepEqual(imageRequests, [])
  assert.equal(await resumed.locator('#stream .end').count(), 1)
  assert.equal(await resumed.locator('#stream .day + [data-seq="91"] + .end:last-child').count(), 1)
  await assertBookmark(resumed)
  check('追加纯文字时保留原引用按钮与焦点，旧图不再申请票据或重新加载')
  await resumed.click('#move')
  await fits(resumed, '#stream')
  await fitsScreen(resumed)
  await resumed.click('#people')
  assert.ok((await resumed.textContent('#sheetContent')).includes(display_name))
  await fits(resumed, '#sheetContent')
  await resumed.click('#sheet .close')
  check('长名字可以展开查看全文，名单和正文没有横向溢出')
  await resumed.click('#mentions')
  await resumed.click('#detail .source .media')
  await resumed.waitForSelector('#picture img')
  await admin('change', { member_id: 'dragon', can_read: false })
  await resumed.waitForSelector('#gate')
  assert.equal(await resumed.locator('article, img').count(), 0)
  assert.equal(await resumed.locator('dialog[open]').count(), 0)
  assert.equal(await resumed.locator('#returnPreview').textContent(), '')
  assert.equal(await resumed.getAttribute('#return', 'aria-label'), null)
  await shot(resumed, 'denied')
  check('浏览原图时撤销阅读权限，页面清除原话、名单与图片')
  await resumed.close()
  await admin('change', { member_id: 'dragon', can_read: true })
  await checkNames(context)
  assert.deepEqual(errors, [])
  writeFileSync(join(evidence, 'phone.json'), JSON.stringify(results, null, 2) + '\n')
} finally {
  await browser?.close()
  await app?.close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
}
