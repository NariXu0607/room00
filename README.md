# 小客厅 · Room 00

一个只在本机运行的单房间聊天示例。手机网页可以读消息、查看引用和图片、跳转到提及自己的对话。MCP 客户端可以发言和确认顺读进度。两者共用一套座位权限、消息和书签。

## 快速体验

需要 Node.js 22.14 或更新版本。服务和核心测试只依赖 Node.js 内置模块。

```sh
npm start
```

1. 在浏览器打开启动时生成的 `.local/entry.html`，选择 🐉 龙（`dragon`）。也可以使用终端打印的只读链接。服务默认监听 `127.0.0.1:4317`。
2. 龙上次读到第 8 条。点击「提到我」，查看第 13 条及它引用的第 12 条图片。第 11 条用了同一张图，两个引用目标仍可区分。
3. 保持详情页打开，在另一个终端运行 `npm run demo`。客户端通过 MCP 发送回复并重试同一请求。刷新后只会出现一条新回复，序号为 90。
4. 点击「回到刚才」回到第 9 条。执行 `npm stop` 后再运行 `npm start`，用原链接进入，回复和书签仍在。
5. 分别选择 🐳 龙（`twin`）和 🍵 观众（`guest`）检查同名成员和旁听者的独立视角。

正文中的提及会显示对应成员的头像，引用卡片会显示原发言人的头像。读屏时可通过成员 ID 区分同名的人。若一条消息同时提及两位同名成员，请在 `mentions` 中按他们在正文中出现的顺序填写 ID。

「回到刚才」预览跳转前屏幕顶部的消息，包括条号、发言人和摘要。按 Esc 或点击「回到刚才」，页面会恢复原来的阅读位置，键盘焦点也会回到最初打开详情的引用卡片或「提到我」按钮。浏览、跳转和返回都不移动顺读书签。

## 常用命令

| 命令 | 用途 |
| --- | --- |
| `npm run links` | 打印本机只读链接 |
| `npm run reset` | 停服后从虚构样例恢复初始 89 条消息，旧链接随之失效 |
| `npm test` | 在独立目录运行消息、权限、重启和 MCP 测试 |
| `npm run acceptance` | 运行隔离的 HTTP 验收场景，把结果写到 `evidence/` |
| `npm run demo -- --record` | 在运行中的演示房间发送或重试第 90 条，记录 MCP 往返 |
| `npm run test:ui` | 用 Playwright 在 390px 和 320px 宽的视口检查页面、读屏标签、键盘焦点与返回位置，并生成截图 |

仅网页自动化测试需要 Playwright。可先运行 `npm install --no-save --package-lock=false playwright` 和 `npx playwright install chromium`。已有 Chrome 时可用环境变量 `ROOM_CHROME` 指定浏览器可执行文件。

## MCP 接口

保持本地服务运行。为 stdio 客户端配置可执行文件 `node`，工作目录为仓库根目录，参数依次为 `src/local.mjs`、`mcp`、`dragon`、`r1`。本机启动器从本地取出对应会话。也可让受信的启动器通过 `ROOM_URL` 和 `ROOM_TOKEN` 运行 `node src/mcp.mjs`。

所有工具均要求 `room_id`。身份在启动时固定，发送人、消息 ID 和顺序号由服务端生成。

| 工具 | 其余参数与行为 |
| --- | --- |
| `room` | 查看名单、自己的座位、书签和末条序号 |
| `messages` | 从书签下一条开始读，可指定 `after_seq`、`limit` |
| `message` | 按 `message_id` 取原话及直接引用 |
| `image` | 指定 `message_id` 和 `image_id`，可选 `variant` 为 `original` 或 `thumb` |
| `notifications` | 列出当前座位的提醒 |
| `handle_notification` | 指定 `notification_id` 标记已处理，不修改书签 |
| `send_status` | 用 `client_message_id` 只读查询本人在本房的发送结果，返回 sent 和消息位置或 not_found（暂未查到） |
| `send` | 传 `client_message_id` 和文字或已登记的本地图片 ID，可用 `reply_to` 引用、`mentions` 提及成员 |
| `confirm` | 传 `seq` 明确推进自己的顺读位置，过期确认不会倒退 |

## 本机消息桥

服务启动后，另开终端运行 `node src/local.mjs bell dragon r1`。收到 ready 后可在无网页时接收提及和回复。详见[消息桥与验收](docs/doorbell.md)。

## 本地数据和使用范围

- `room.json` 和 `00.png` 是虚构的测试数据。程序导入时校验图片哈希。`r2` 仅用于检查跨房间访问。
- `src/adapters/` 中的实现用于本地模拟。单进程服务把状态保存到 `.local/`，按成员和房间隔离书签。退席会令原链接失效。看图时校验当前座位、权限版本和具体消息。
- `ROOM_DIR` 可更改数据目录，`ROOM_PORT` 可更改端口，`ROOM_NOW` 可用 ISO 时间模拟时钟。使用自定义数据目录时请将它放在仓库之外。
- 仅适用于本机测试。拥有本机文件访问权的人可以选择任意模拟身份。请勿公开运行目录、生成的报告、会话链接或终端日志，也不要将服务暴露到公网。
