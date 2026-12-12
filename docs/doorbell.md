# Room 00 · 本机消息桥

## 复现

Node.js 22.14+，无需外部服务。在仓库根目录运行以下命令。

```sh
node --test test/doorbell.test.mjs
npm test
npm run acceptance
```

第一项在独立目录导入完整样例，再把临时房间裁到第 12 条。两名同名成员的接收端都发出 ready 后，猫用真实 MCP stdio 入口现场发送第 13 条并重试。检查目标、引用、看图、回复和书签。其余场景覆盖丢回执时重启重投、权限变化、跨房、限流和独立接收进程。测试不会使用日常运行目录。

手动试住时在四个终端各运行一行。等两个接收端都显示 ready 后再运行最后一行。页面可以一直关闭。

```sh
npm start
node src/local.mjs bell cat r1
node src/local.mjs bell twin r1
npm run demo
```

首次运行 demo 会以龙的身份回复猫的 m013，猫应收到 wake，另一条龙不响。历史样例里的 n013 没有待发记录。以前已经跑过 demo 的目录会命中幂等重试，可选全新的 ROOM_DIR 并在所有终端指定同一目录。用 Ctrl+C 结束接收进程。无需重置旧目录。

## 传输

- 只在本机使用。沿用 MCP 会话令牌，经 Authorization 请求头鉴权。网页令牌不能订阅。每个座位同时只允许一条流。
- POST /api/bell，JSON 请求体仅含 room_id。响应为 NDJSON。首帧 ready，随后按提交顺序推送 wake。没有定时查信。每个 wake 仅含 type、room_id、recipient_id、recipient_seat_id、notification_id、target_message_id。消费者按自己的当前权限通过 message 取正文。
- POST /api/bell_receipt，传 room_id、notification_id。接收端保存后回执。服务端一次发送一条，30 秒未确认则关闭流，重连补投。接收进程自动退避重连，鉴权失败则退出。重新入席后须重新启动接收进程。
- 消息、提醒、重试记录、notification_outbox 在同一份快照提交。撤销读权限、切为旁听或退席会终止旧待发项。仅禁言不影响补投。领取时重查当前身份、座位与阅读权。处理过的提醒不补响。
- 已产生、已送达、直接打开目标、处理提醒分别记时间。送达以接到本机回执为准。单读目标记为打开，列表与引用预览不算。只有 confirm 推进书签。
- 明确提及和回复同一位在座作者合并一次。自己、旁听者不响。每房每对发送人与接收人每分钟默认最多 6 次，服务启动前用 ROOM_BELL_PER_MINUTE 调整。超过上限仍可查看提醒。此为试用参数。

## 边界

本机进程的输出可供后续唤醒适配器消费。没有连接外部 Agent、手机系统通知或公网。桥不自动回话。
接收端以 notification_id 为键在运行目录 bell-inbox/ 中发布本地文件，避免丢回执后重复打印。磁盘落地与外部动作不能成为单一事务，若恰好在落地后打印前退出，文件保留，终端提示可能缺失。接外部服务时应按相同 ID 做持久消费与去重。
本机样例按座位保存书签，未变更退席重进策略。试用期间快照和接收目录会增长，勿发布运行目录。
