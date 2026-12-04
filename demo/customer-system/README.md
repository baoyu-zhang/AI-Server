# 客户系统分模块 demo

本目录把"客户已有系统怎么接 AI-Server"拆成 6 个模块，每个模块对应一条真实集成能力。
`server.cjs` 只做装配；所有业务逻辑在各模块里，换成真实客户系统时逐模块替换实现即可。

## 启动

```bash
# AI-Server 侧（server/.env 或环境变量）：
#   SSO_ISSUERS='[{"iss":"oa","secret":"<32位随机串>","logoutUrl":"http://127.0.0.1:3100/sso/logout-callback"}]'
#   MCP_SERVERS='[{"name":"our-oa","transport":"http","url":"http://127.0.0.1:3100/mcp",
#                 "headers":{"Authorization":"Bearer demo-token"},"enabled":true,
#                 "requireApproval":"auto","allowTools":["queryEmployee","createTicket"]}]'
#   WEBHOOK_ALLOW_PRIVATE=1   # 仅 demo 需要：允许注册本机地址（默认拦内网是 SSRF 防护）

# 客户系统侧：
AI_SERVER_API_KEY=sk-<管理页签发> \
SSO_SECRET=<与 SSO_ISSUERS 同 iss 的 secret> \
npm run demo:customer
```

打开 `http://localhost:3100/`。

## 模块清单

| 模块 | 方向 | 对应 AI-Server 能力 | 换成真实客户系统时要改什么 |
|---|---|---|---|
| `config.js` | — | — | 密钥改接客户密钥管理系统，禁止硬编码 |
| `portal-session.js` | — | — | 换成客户已有的登录/会话体系 |
| `sso-client.js` | 客户 → AI | `POST /api/auth/sso`、`/api/auth/sso/logout`、反通道回调 | 票据签发接客户真实员工库（sub 用员工 uid） |
| `ai-client.js` | 客户 → AI | `POST /v1/chat/completions` | 历史存储换成客户侧持久层；会话 id 用业务实体 id |
| `webhook-receiver.js` | AI → 客户 | webhook 推送 + `GET /api/webhooks/:id/deliveries` 排查 | secret 持久化；按 X-Delivery-Id 幂等落库；高可靠场景走轮询 |
| `mcp-tools.js` | AI → 客户 | `MCP_SERVERS` 外连 | 工具实现换成客户真实 DB/API；写工具保留审批 |

## 演示流程

1. **SSO 免登录**：首页点"以张三免登录进入 AI" → 门户后端签票 → AI-Server 建用户 `sso-oa-E001` 并发 session → 门户建立本地会话。
2. **问 AI**：首页输入框走 `/ask-ai` → 门户后端用 API Key 调 `/v1`，追问自动带历史。
3. **Webhook**：SSO 登录后拿到的就是 session 凭证，demo 用它注册 webhook（管理操作不允许 API Key，这是刻意设计）；`self-test` 按钮发一条与 AI-Server 同字节形态的合成事件，验证验签与幂等去重。
4. **MCP**：AI-Server 配好 `MCP_SERVERS` 后，在 3000 聊天问"查一下张三的工位"；"建个工单"走审批卡片。
5. **单点登出**：门户页登出按钮 = 方向 A（作废 AI-Server 该用户全部 session）；重启 AI-Server 配好 `logoutUrl` 后，在 3000 页面登出 = 方向 B（本 demo 收到通知并清本地会话，看控制台日志）。

## 排查

- SSO 401：核对两侧 secret、iss 一致；票据 2 分钟有效，时钟偏差过大也会拒。
- Webhook 注册 400：demo 地址是本机，AI-Server 默认拦内网（SSRF 防护），演示用 `WEBHOOK_ALLOW_PRIVATE=1`。
- Webhook 收不到：先看 AI-Server `GET /api/webhooks/:id/deliveries`（重试次数/状态码），再看本 demo `/webhooks/ai-server/events`。
