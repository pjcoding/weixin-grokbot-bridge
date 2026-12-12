# 微信 ⇄ Grok Bot 桥接：部署指南

本工程是在 weixin-agent-bridge（ClawBot / iLink 协议）基础上做的版本，已包含：文字和图片/文件双向收发、`wechat_push` 主动推送，并新增 **Grok Bot Webhook 自动唤醒**：微信收到你本人的消息后，Worker 会向 Grok Bot 的 Webhook 触发器 `POST` 一条 JSON，唤醒 Grok Bot 处理并通过 MCP 工具回复。

全部运行在你自己的 Cloudflare Workers 上，使用 Durable Objects（SQLite），**不需要 VPS、不需要 OpenAI Key、不需要 D1/KV/R2/Queue/Cron**，可在 Free 套餐运行。

## 0. 先决条件

- Cloudflare 账号（Free 即可）。
- 微信里已开通 **ClawBot** 插件（本桥接就是绑定这个机器人；不是公众号、企业微信）。
- Node.js 22+（仅本地命令行部署需要）。
- Grok Bot 中已创建好 Webhook 触发器路由（Routine「微信消息接入」），并从它的面板复制出 **Webhook URL** 和 **发送密钥（Secret）**。这两项只填进 Cloudflare，**不要发给任何人、不要写进文件**。

## 1. 需要部署的文件

整个工程目录（Git 克隆或压缩包解压后的根目录），关键文件：

| 路径 | 作用 |
|---|---|
| `wrangler.jsonc` | Worker 名 `weixin-grokbot-bridge`、2 个 Durable Object 绑定与 migrations、`nodejs_compat`、`keep_vars` |
| `src/index.ts` | 路由入口 |
| `src/account.ts` | 微信长轮询、消息入库、推送、Grok Webhook 投递 |
| `src/grok-webhook.ts` | Grok Webhook 配置校验、请求体、重试退避 |
| `src/mcp.ts` 等 | MCP 工具实现 |
| `package.json` / `package-lock.json` | 依赖（`qrcode`、`wrangler` 等） |

不要上传：`node_modules`、`.wrangler`、`.dev.vars`，以及任何真实凭证或私人诊断日志。

## 2. 生成管理令牌 BRIDGE_TOKEN

至少 32 个字符的随机串，本机任意终端执行：

```
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

把输出保存好（密码管理器）。这个值既用于扫码页登录，也是之后 Grok Bot 连接 `/mcp` 的 Bearer 令牌。

## 3. 部署方式（二选一）

### 方式 A：本地命令行（最直接）

```bash
git clone https://github.com/pjcoding/weixin-grokbot-bridge.git
cd weixin-grokbot-bridge
npm ci
npx wrangler login          # 浏览器里授权你的 Cloudflare 账号
npx wrangler deploy
```

部署成功后终端会打印 Worker 地址，形如 `https://weixin-grokbot-bridge.<你的子域>.workers.dev`。

### 方式 B：GitHub 导入（Workers Builds）

1. 把本工程推到你自己的 **私有** GitHub 仓库（不要提交任何密钥）。
2. Cloudflare Dashboard → **Workers & Pages** → **Create** → **Import a repository** → 选仓库。
3. Project name 用 `weixin-grokbot-bridge`（必须与 `wrangler.jsonc` 里的 `name` 一致）。
4. Build command 留空（或 `npm run build`），Deploy command 用 `npx wrangler deploy`，保存并部署。

> 注意：Worker 名不同于旧的 `weixin-agent-bridge`，所以不会覆盖你之前给 ChatGPT Dot 部署的那个。

## 4. 配置变量和 3 个 Secrets

打开：Cloudflare Dashboard → **Workers & Pages** → 点 `weixin-grokbot-bridge` → **Settings** → **Variables and Secrets** → **Add**。

| 名称 | 类型 | 值 |
|---|---|---|
| `BRIDGE_TOKEN` | **Secret** | 第 2 步生成的令牌（≥32 字符） |
| `GROK_WEBHOOK_URL` | **Secret** | Grok Bot Webhook URL（必须 `https://`） |
| `GROK_WEBHOOK_SECRET` | **Secret** | Grok Bot Webhook 的签名密钥（自定义的那串随机串，须与 Grok Bot 触发器上注册的一致）。Worker 不发送它本身，只用它计算 `X-Grok-Signature` HMAC-SHA256 签名 |
| `APP_ORIGIN` | Variable（明文） | Worker 根地址，如 `https://weixin-grokbot-bridge.<你的子域>.workers.dev`，**不带结尾斜线、不带 `/mcp`** |

`APP_ORIGIN` 不是密钥，但必须设置，否则网页扫码页的请求会被来源校验拒绝。命令行方式也可以：

```
npx wrangler secret put BRIDGE_TOKEN
npx wrangler secret put GROK_WEBHOOK_URL
npx wrangler secret put GROK_WEBHOOK_SECRET
```

（`wrangler.jsonc` 已设置 `keep_vars: true`，之后重新部署不会清掉你在 Dashboard 里配置的变量。）保存后 Cloudflare 会自动应用新配置；如页面提示需要重新部署，点 Deploy 即可。

不填 `GROK_WEBHOOK_URL` / `GROK_WEBHOOK_SECRET` 时，唤醒功能静默关闭，其余功能照常。

## 5. 扫码绑定微信

路由来自 `src/index.ts`：

- **`GET /`** 即 `https://<你的 Worker 域名>/`：绑定页面。
- 页面里输入 `BRIDGE_TOKEN` → 点 **生成绑定二维码**（页面调用 `POST /api/login/start`）→ 用要接入的那个微信扫码确认 → 点 **检查扫码结果**（`POST /api/login/status`）直到显示已绑定。
- **刷新连接状态** 按钮调用 `GET /api/status`。
- 断开绑定：页面 **断开微信绑定** 按钮（`POST /api/disconnect`）。

绑定的就是你扫码的那个微信号：**只有这个账号发来的消息会入库、会触发 Webhook**，其他人的消息一律丢弃。每个部署只能绑定一个微信。

绑定后，请先在微信里给 ClawBot 发一句话（比如“你好”）——Grok 回复和主动推送都需要用到你最近一条消息带来的会话凭据。

## 6. 自测 Webhook 连通性

```
curl -X POST https://<你的 Worker 域名>/admin/test-webhook -H "Authorization: Bearer <BRIDGE_TOKEN>"
```

PowerShell：

```
Invoke-RestMethod -Method Post -Uri https://<你的 Worker 域名>/admin/test-webhook -Headers @{Authorization="Bearer <BRIDGE_TOKEN>"}
```

返回 `{"configured":true,"ok":true,...}` 表示 Grok Webhook 通了（会真实触发一次 Grok Bot 的 Routine，事件名是 `wechat.webhook.test`，应忽略它）。`configured:false` 表示 URL/密钥没配好（URL 必须 https）；`status` 为 401/403 表示密钥不对；`redirect_not_allowed` 表示 URL 发生了跳转（本工程不跟随跳转，请填最终地址）。测试成功时，之前失败过的待投递消息会被重新排队。

## 7. 其他路径（均需 `Authorization: Bearer <BRIDGE_TOKEN>`，页面 `/` 除外）

| 路径 | 说明 |
|---|---|
| `POST /mcp` | MCP 服务（Streamable HTTP，JSON 响应），Grok Bot 连这个 |
| `GET /api/status` | 连接与队列状态，含 `grokWebhookConfigured/Pending/Failed`（不含 URL、密钥） |
| `POST /admin/test-webhook` | Webhook 自测，只认 BRIDGE_TOKEN |
| `POST /api/login/start`、`/api/login/status` | 扫码绑定 |
| `POST /api/disconnect` | 断开微信并清空本地数据 |
| `POST /api/oauth/revoke` | 撤销 OAuth 授权（Grok Bot 用静态 Bearer，不涉及） |

没有单独的健康检查路径；用 `GET /api/status`（需令牌）。

## 8. 部署完成后需要回传给 Grok Bot 的信息

1. **Worker 地址**：`https://<你的 Worker 域名>`（Grok Bot 会连接 `https://<域名>/mcp`）。
2. **`BRIDGE_TOKEN`**：作为 MCP 的 `Authorization: Bearer` 令牌。请只通过聊天里的安全输入表单提交，不要写进任何文件或仓库。

**不要**把 `GROK_WEBHOOK_URL`、`GROK_WEBHOOK_SECRET` 发给任何人，它们只存在于你的 Cloudflare Secrets 中。

## 9. Webhook 请求格式（供 Routine 参考）

`POST <GROK_WEBHOOK_URL>`，请求头：`Content-Type: application/json`、`X-Grok-Signature: t=<unix秒>,v1=<小写十六进制 HMAC-SHA256(GROK_WEBHOOK_SECRET, "<t>.<原始请求体>")>`、`X-Webhook-Id: <messageId>`。**不再发送 `Authorization` 头**，签名密钥不会明文出现在请求中。每次重试都会用新的时间戳重新签名。请求体：

```json
{
  "event": "wechat.message.created",
  "messageId": "…",
  "text": "消息文字；带附件时末尾追加 [微信附件：图片、文件]",
  "hasAttachment": true,
  "attachmentCount": 1,
  "attachments": [{"index": 0, "kind": "image", "mimeType": "image/*", "filename": "微信图片"}],
  "createdAt": "2026-12-12T08:00:00.000Z"
}
```

- 附件只有元数据；Grok 用 MCP 工具 `wechat_get_attachment(messageId, index)` 取内容（入站图片/文件最大 2 MiB，保留 24 小时）。`mimeType` 是按类型/扩展名推测，实际类型以工具返回为准。
- 投递是 **至少一次**：Worker 先把事件写入 Durable Object，再投递；失败按 5s、10s、20s… 指数退避（上限 5 分钟）共重试 6 次，之后标记为 failed（`/api/status` 里 `grokWebhookFailed`），消息仍可通过 `wechat_receive` 读取。Routine 应按 `messageId` 去重。
- 回复用 `wechat_reply(messageId, text)`；图片 `wechat_reply_image`（PNG/JPEG ≤4 MiB）；文件 `wechat_reply_file`（≤2 MiB）。
- 事件 `wechat.webhook.test` 只是连通性测试，不要回复。

## 10. 已知限制

- **主动推送 `wechat_push`**：只能发给绑定的主人，使用你最近一条微信消息的会话凭据，约 24 小时内有效，且每条入站消息后可主动发的条数有限（社区实测约 10 条）。超限或过期时返回结构化错误：`reason: rate_limited | window_closed`（`ret=-2`）或 `session_expired`（需重新扫码）。解决办法是在微信里给 ClawBot 发一句话。没有自动保活提醒。
- **Free 套餐余量**：本桥接靠 Durable Object 全天长轮询微信，按 128MB 估算约占 Free 每日时长额度（13,000 GB-s）的八成；超额后当天请求会报错而不会扣费。需要观察，不够时可升级到 Workers Paid。
- 图片/文件加解密使用 `nodejs_compat` 的 `node:crypto`（AES-128-ECB）。测试在 Miniflare/workerd 中通过，但**需要你部署后用真实微信实测**一次收图和发图。
- Webhook Routine 的运行上下文取决于 Grok Bot 的触发器配置，不保证与原有聊天会话共享上下文。
- 本工程是实验性个人自托管，未做生产级安全审计。

## 11. 本地测试

```
npm ci
npx tsc --noEmit
npm test
```
