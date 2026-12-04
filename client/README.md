# AI-Server 统一接入 SDK

一个配置收敛 6 种接入方式：`/v1`、`/agui`、Webhook、MCP、SSO、租户上下文。服务端零改动；零第三方依赖。

```
client/
  node/     Node.js 版（CommonJS + .d.ts，Node >= 18）
  python/   Python 版（纯标准库，Python >= 3.9）
```

## 设计约定

| 约定 | 内容 |
|---|---|
| 一个配置对象 | `baseUrl` / `tenantId` / `auth` / `chat` / `webhook` / `sso` / `mcp` |
| 凭证 | `Authorization: Bearer ...`；`apiKey` / `session` / `ssoTicket` 三种模式 |
| 租户 | 所有请求自动带 `X-Tenant-Id` |
| 统一事件 | `text` / `tool` / `approval` / `sources` / `usage` / `done` / `notice` / `error` |
| Webhook | 验签 + `X-Delivery-Id` 幂等；注册必须用 session，不能用 API Key |
| 错误 | 统一 `AiClientError`，带 `status` / `code` / `retryable` |

## Node 快速开始

```js
const { createAiClient } = require('ai-server-client')

const client = createAiClient({
  baseUrl: 'http://127.0.0.1:3000',
  tenantId: 'acme',
  auth: { mode: 'apiKey', credential: process.env.AI_API_KEY },
  chat: { transport: 'openai' }
})

for await (const event of client.chat({ messages: [{ role: 'user', content: '你好' }] })) {
  if (event.type === 'text') process.stdout.write(event.delta)
}
```

切换到 AG-UI 只改 `transport: 'agui'`，业务代码不变；审批事件统一为 `type: 'approval'`。

### 客户自助查询（用量 / 回调对账）

```js
const { detail, summary, quota, tenantQuota } = await client.usage({ limit: 20 })
const hooks = await client.webhook.list({ sessionToken })            // 查询也要 session，API Key 不行
const rows = await client.webhook.deliveries('wh1', { limit: 20, sessionToken })
```

```python
usage = client.usage(limit=20)
hooks = client.webhook_list(session_token=session_token)
rows = client.webhook_deliveries("wh1", limit=20, session_token=session_token)
```

`usage` 走 API Key 即可（服务端 `/api/usage` 两种凭证都接受），一次返回个人明细、汇总、配额进度和租户配额；`webhook.list/deliveries` 与注册一样**强制 session**，传错凭证时 SDK 直接给 `SESSION_REQUIRED`，不会发出一个注定 401 的请求。`deliveries` 里的 `X-Delivery-Id` 可用于接收方幂等去重。

自检：

```bash
cd client/node
npm test
AI_SERVER_URL=http://127.0.0.1:3000 AI_API_KEY=sk-... npm run doctor
```

## Python 快速开始

```python
from ai_server_client import AiClient

client = AiClient(base_url="http://127.0.0.1:3000", api_key=os.environ["AI_API_KEY"])
for event in client.chat([{"role": "user", "content": "你好"}]):
    if event["type"] == "text":
        print(event["delta"], end="")
```

## 边界

- SDK 不绕过服务端限制：Webhook 注册仍需 session；`/v1` 没有审批工具，写操作走 `/agui`。
- SDK 不解决服务端单实例、HA、计费、自助开通。
- iframe 嵌入受 `X-Frame-Options: SAMEORIGIN` 限制，需同源反向代理。
