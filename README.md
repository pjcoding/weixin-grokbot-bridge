# weixin-grokbot-bridge

![WeChat × Grok Bot — Cloudflare Workers](docs/banner.svg)

[![Follow on X](https://img.shields.io/badge/Follow%20on%20X-%40JunPan712009-000000?logo=x&logoColor=white)](https://x.com/JunPan712009)

**关注项目维护者：** [@JunPan712009](https://x.com/JunPan712009) · 分享 AI 工具、开源项目和部署实践。

![License](https://img.shields.io/badge/License-MIT-green) ![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020) ![TypeScript](https://img.shields.io/badge/TypeScript-3178C6) ![Node.js](https://img.shields.io/badge/Node.js-22%2B-339933) ![Grok Bot](https://img.shields.io/badge/Grok-Bot-black) ![WeChat](https://img.shields.io/badge/WeChat-07C160) ![GitHub Stars](https://img.shields.io/github/stars/pjcoding/weixin-grokbot-bridge)

把 **Grok Bot** 接进**微信**：在微信里直接给 Grok Bot 发消息，它自动被唤醒、处理，再把回复发回微信。

- **零服务器**：不需要 VPS、不需要电脑 24 小时开机、不需要本地常驻程序，也不需要模型 API Key。
- **桥接服务可运行在 Cloudflare Workers 免费版**：只用 2 个 SQLite Durable Objects，不依赖 D1 / KV / R2 / Queue / Cron。
- **双向文字、图片、文件**：微信 ↔ Grok Bot 都能收发文字、图片和文件。
- **消息驱动自动唤醒**：微信收到你本人的消息后，Worker 通过签名 Webhook 通知 Grok Bot，无需定时轮询 Grok Bot。
- **主动推送**：`wechat_push` 可把定时任务结果、提醒等主动发到你的微信（受微信协议窗口限制，见下文）。

> 本项目是**衍生项目**，不是从零原创。核心桥接框架来自 [devinqiu888/weixin-agent-bridge](https://github.com/devinqiu888/weixin-agent-bridge)（MIT）；双向图片/文件与主动推送来自该项目面向 ChatGPT Dot 的社区修改版，本仓库再加入 Grok Bot 适配。详见 [原作者与参考项目致谢](#原作者与参考项目致谢)。

---

**费用说明：** 桥接部署可在 Cloudflare 免费额度内运行；Grok Bot 自身的订阅或使用费用不包含在内。实际用量请以 Cloudflare 后台为准。

**快速入口：** [中文部署指南](DEPLOY_GROKBOT.md) · [安全说明](docs/SECURITY.md) · [反馈问题](https://github.com/pjcoding/weixin-grokbot-bridge/issues)

## 目录

- [系统架构](#系统架构)
- [功能一览](#功能一览)
- [快速部署（四步）](#快速部署四步)
- [环境变量与 Secrets](#环境变量与-secrets)
- [MCP 工具](#mcp-工具)
- [技术实现亮点](#技术实现亮点)
- [已知协议边界与限制](#已知协议边界与限制)
- [原作者与参考项目致谢](#原作者与参考项目致谢)
- [本仓库新增与改造内容](#本仓库新增与改造内容)
- [安全与隐私](#安全与隐私)
- [开发与测试](#开发与测试)
- [许可证](#许可证)

## 系统架构

```mermaid
flowchart LR
    WX["微信 App<br/>ClawBot 会话"]
    subgraph CF["你自己的 Cloudflare 账号（Workers 免费版）"]
      WK["Worker 路由<br/>/ · /mcp · /api/* · /admin/test-webhook"]
      DO1["WeixinAccount<br/>SQLite Durable Object<br/>轮询 · 消息 · 附件 · outbox"]
      DO2["OAuthState<br/>SQLite Durable Object<br/>（OAuth 兼容，Grok Bot 不使用）"]
    end
    GB["Grok Bot"]

    WX -- "iLink getupdates 长轮询" --> DO1
    DO1 -- "签名 Webhook<br/>X-Grok-Signature" --> GB
    GB -- "MCP Streamable HTTP<br/>Authorization: Bearer BRIDGE_TOKEN" --> WK
    WK --> DO1
    DO1 -- "iLink sendmessage / CDN 媒体" --> WX
```

两条链路：

1. **微信 → Grok Bot（唤醒）**：`WeixinAccount` 通过 Durable Object alarm 持续长轮询微信 iLink 的 `getupdates`；收到**绑定主人**的新消息后写入 SQLite，并放入 `grok_outbox`，随后以 HMAC-SHA256 签名的 `POST` 投递到 Grok Bot 的 Webhook 触发器。
2. **Grok Bot → 微信（处理与回复）**：Grok Bot 通过远程 MCP（`/mcp`）调用工具读取消息/附件，并把文字、图片、文件回复发回原微信会话；需要时也可用 `wechat_push` 主动推送。

## 功能一览

| 能力 | 说明 |
|---|---|
| 文字双向 | 微信发文字 → 唤醒 Grok Bot → `wechat_reply` 回复原会话 |
| 图片双向 | 入站图片解密下载（`wechat_get_attachment`）；出站 PNG/JPEG 加密上传（`wechat_reply_image`，≤ 4 MiB） |
| 文件双向 | 入站文件解密下载；出站任意文件（`wechat_reply_file`，≤ 2 MiB） |
| 自动唤醒 | Grok Bot 原生 Webhook 触发，带持久化重试队列 |
| 主动推送 | `wechat_push`，仅发给绑定的主人，带幂等键 |
| 主人限定 | 只接收扫码绑定的那个微信账号的消息，其他人的消息直接丢弃 |
| 自检 | `POST /admin/test-webhook` 一键测试 Webhook 连通性 |

## 快速部署（四步）

> 前置条件：Cloudflare 账号（免费版即可）、微信中已开通 **ClawBot**、Node.js 22 或更高版本（当前 wrangler 的要求）、一个支持远程 MCP 与 Webhook 触发器的 Grok Bot。

**第 1 步：获取代码并安装依赖**

```bash
git clone https://github.com/pjcoding/weixin-grokbot-bridge.git
cd weixin-grokbot-bridge
npm ci
```

**第 2 步：生成管理令牌并部署**

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"   # 生成 BRIDGE_TOKEN，妥善保存
npx wrangler login
npx wrangler deploy
```

Windows PowerShell 5.1 不支持 `&&`，请逐条执行。部署完成后记下 Worker 地址，形如 `https://weixin-grokbot-bridge.<你的子域>.workers.dev`。

**第 3 步：配置变量与 Secrets，扫码绑定微信**

在 Cloudflare 后台 **Workers & Pages → weixin-grokbot-bridge → Settings → Variables and Secrets** 添加下表中的配置（详见下一节）。然后打开 `https://<你的 Worker 域名>/`，输入 `BRIDGE_TOKEN`，点击「生成绑定二维码」，用你自己的微信扫码，再点「检查扫码结果」。绑定后请在微信里先给 ClawBot 发一句话。

**第 4 步：在 Grok Bot 中接入**

1. 把 `https://<你的 Worker 域名>/mcp` 添加为远程 MCP 服务器，请求头使用 `Authorization: Bearer <BRIDGE_TOKEN>`。
2. 在 Grok Bot 中创建一个 **Webhook 触发器** Routine，用于接收微信新消息。
3. 把该触发器的 Webhook 地址填入 `GROK_WEBHOOK_URL`；签名密钥填入 `GROK_WEBHOOK_SECRET`（须与触发器上注册的密钥一致）。
4. 自测：`curl -X POST https://<你的 Worker 域名>/admin/test-webhook -H "Authorization: Bearer <BRIDGE_TOKEN>"`，返回 `ok: true` 即连通。

更详细的分步说明、操作位置和排错见 **[DEPLOY_GROKBOT.md](DEPLOY_GROKBOT.md)**。

## 环境变量与 Secrets

| 名称 | 类型 | 必填 | 说明 |
|---|---|---|---|
| `BRIDGE_TOKEN` | Secret | 是 | 至少 32 字符的随机串。用于扫码页登录、管理接口，以及 Grok Bot 调用 `/mcp` 的 Bearer 令牌 |
| `APP_ORIGIN` | 明文变量 | 是 | Worker 根地址，如 `https://weixin-grokbot-bridge.<你的子域>.workers.dev`，不带结尾斜线和 `/mcp` |
| `GROK_WEBHOOK_URL` | Secret | 唤醒需要 | Grok Bot Webhook 触发器地址，必须是 `https://` |
| `GROK_WEBHOOK_SECRET` | Secret | 唤醒需要 | 用于计算 `X-Grok-Signature` 的 HMAC-SHA256 签名密钥，不会明文发送 |
| `EVENTS_DISCOVERY_ENABLED` / `CALLBACK_HOSTS` | 变量 | 否 | 原项目的 OpenAI MCP Events 配置，Grok Bot 场景保持默认关闭即可 |

命令行设置 Secret：

```bash
npx wrangler secret put BRIDGE_TOKEN
npx wrangler secret put GROK_WEBHOOK_URL
npx wrangler secret put GROK_WEBHOOK_SECRET
```

本地开发可复制 `.dev.vars.example` 为 `.dev.vars` 并填入占位值；`.dev.vars` 已被 `.gitignore` 忽略。

## MCP 工具

| 工具 | 作用 |
|---|---|
| `wechat_status` | 查看连接状态与队列计数 |
| `wechat_receive` | 读取待处理消息（不消费） |
| `wechat_reply` | 回复某条已收到消息的文字 |
| `wechat_get_attachment` | 读取入站图片/文件内容 |
| `wechat_reply_image` | 回复 PNG/JPEG 图片 |
| `wechat_reply_file` | 回复文件 |
| `wechat_push` | 主动向绑定主人推送文字通知 |
| `wechat_disconnect` | 断开微信绑定并清除本地数据 |

所有会发送消息的工具都只能发给绑定的主人，不接受任意收件人参数。

## 技术实现亮点

- **`X-Grok-Signature` 签名**：Stripe 风格请求头 `t=<unix 秒>,v1=<小写十六进制>`，其中 `v1 = HMAC-SHA256(GROK_WEBHOOK_SECRET, "<t>.<原始请求体>")`，使用标准 Web Crypto 计算。密钥本身不随请求发送，每次重试都用新时间戳重新签名。
- **`grok_outbox` 持久化重试**：新消息先与入库同一事务写入 SQLite 队列，再投递；失败按指数退避重试（5 秒起，上限 5 分钟，最多 6 次），投递失败不会影响微信轮询和消息入库。投递为至少一次，接收方应按 `messageId` 去重。
- **微信媒体加解密**：微信 CDN 媒体使用 AES-128-ECB。出站流程为 `getuploadurl` → 加密 → 上传 CDN → `sendmessage`；入站从 CDN 下载后解密。实现依赖 `nodejs_compat` 下的 `node:crypto`，并对 CDN 域名、路径、大小和跳转做了校验。
- **`POST /admin/test-webhook`**：仅接受 `BRIDGE_TOKEN`，发送一条标记为 `wechat.webhook.test` 的测试事件；返回是否已配置、HTTP 状态等，不回显地址和密钥。
- **可靠发送语义**：发送前写入预约记录，结果不确定时不自动重发，避免重复消息；`wechat_push` 对 `ret=-2`（限流/窗口过期）和 `errcode -14`（登录失效）返回结构化错误。

## 已知协议边界与限制

- **约 24 小时主动推送窗口**：机器人向微信发消息需要使用你最近一条入站消息带来的 `context_token`。你超过约 24 小时没有在微信里发消息时，`wechat_push` 可能失败并返回 `needs_owner_message` 或 `window_closed`。这不影响「你发消息 → 它回复」：你随时发一个字即可恢复。
- **单次激活约 10 条**：同一窗口内机器人主动发出的消息条数有限（社区实测约 10 条），超出或短时间连发会返回 `ret=-2`。建议把回复和推送合并成较少的消息。以上数值来自社区实测，不是腾讯官方文档，可能变化。
- **需要确认卡片的操作**：输入密钥、连接器授权、高风险操作审批等需要在 Grok Bot 网页或 App 中点击确认卡片，微信里无法完成。
- **免费版额度**：Durable Object 会全天轮询微信，估算占用 Free 套餐每日 Durable Objects 时长额度的大部分，请留意用量。
- **单账号**：每个部署只绑定一个微信账号。
- **会话上下文**：Webhook Routine 的运行上下文取决于 Grok Bot 的实际触发器配置，不保证与原有聊天会话共享上下文。
- **原型性质**：未做生产级安全审计；真实微信上的图片收发请部署后自行实测。

## 原作者与参考项目致谢

本仓库是在他人开源工作之上的改造，特此致谢并区分贡献：

- **原始桥接项目：[devinqiu888/weixin-agent-bridge](https://github.com/devinqiu888/weixin-agent-bridge)（MIT License）**
  提供了本仓库的核心：Cloudflare Workers + Durable Objects 桥接框架、微信 iLink 长轮询与扫码绑定、基础 MCP 服务（`/mcp`）、OAuth、单主人过滤、消息去重与发送状态跟踪。iLink 协议适配源自腾讯 [openclaw-weixin](https://github.com/Tencent/openclaw-weixin) 2.4.10，见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- **社区修改版（基于上述原项目，面向 ChatGPT Dot）**
  在原项目之上补充了双向图片与文件传输（`image-inbound.ts`、`image-outbound.ts`、`file-outbound.ts`）、`wechat_push` 主动推送和多段回复去重。本仓库的图片/文件与推送代码来自该修改版。
- **主动推送思路参考：[krapnikkk/Cloudflare-WeChat-Notifier](https://github.com/krapnikkk/Cloudflare-WeChat-Notifier)（MIT License）**
  参考了其基于 `context_token` 的主动推送设计（保存最近入站消息的会话凭据，再据此主动发送）。本仓库未直接复制其代码。

原项目面向 ChatGPT Dot，通过 OpenAI MCP Events 唤醒；本仓库保留了这部分代码，但 Grok Bot 场景不使用。

## 本仓库新增与改造内容

相对原始项目和社区修改版，本仓库新增/调整了：

- **Grok Bot 原生 Webhook 自动唤醒**：新增 `src/grok-webhook.ts`，在收到绑定主人的新消息时向 Grok Bot Webhook 触发器投递 JSON（`wechat.message.created`，含附件元数据，不含二进制）。
- **`X-Grok-Signature` HMAC-SHA256 签名与 `grok_outbox` 重试队列**：签名投递、持久化队列、有限次指数退避重试。
- **双向图片与文件传输**：沿用社区修改版的实现，并纳入 Grok Bot 的使用流程。
- **`wechat_push` 及结构化错误**：沿用社区修改版的主动推送，并补充 `ret=-2` / `errcode -14` 的结构化错误返回。
- **`POST /admin/test-webhook`**：Webhook 连通性自检接口。
- **部署文档 [DEPLOY_GROKBOT.md](DEPLOY_GROKBOT.md)**：面向 Grok Bot 的中文部署指南。
- Worker 名称改为 `weixin-grokbot-bridge`，避免覆盖原有部署。

## 安全与隐私

- 所有密钥（`BRIDGE_TOKEN`、`GROK_WEBHOOK_URL`、`GROK_WEBHOOK_SECRET`）只通过 Cloudflare Secrets 或本地 `.dev.vars` 配置，**不要写进源码、配置文件或提交到仓库**。
- 微信机器人令牌和消息保存在你自己的 Durable Object 中。更多说明见 [docs/SECURITY.md](docs/SECURITY.md)。
- 提交前请用 `git status --short` 和 `git diff --cached` 检查，确认没有 `.dev.vars`、`.wrangler/`、`node_modules/` 或包含个人信息的文件。`.gitignore` 不会清除已经被 Git 跟踪的文件或历史提交中的凭证；如果曾经泄露，请立即轮换相关密钥，并清理历史。不要公开包含登录二维码、聊天内容、认证头或完整 Webhook 地址的日志和截图。

## 开发与测试

```bash
npm ci
npx tsc --noEmit
npm test
npx wrangler deploy --dry-run
```

## 许可证

[MIT](LICENSE)。请保留原项目及第三方的版权声明。
