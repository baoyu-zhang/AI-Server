# 种子客户试点系统（星河人才 · 招聘初筛工作台）

这是一个**能跑真实业务闭环**的客户侧 Demo，不是单纯的聊天页。它模拟一家种子客户（星河人才）已有的人事系统：自带岗位 JD 和候选人简历，通过**统一 SDK**（`client/node`）调用 AI-Server 完成简历初筛，把 AI 结果落回自己的业务库，并支持人工决策与 Webhook 回调对账。

> 业务代码里**没有** `/agui`、`/v1` 的 fetch，也没有手写 SSE 解析和 HMAC 验签——全部通过 `createAiClient()` 完成。

---

## 一、它能演示什么

| 演示点 | 业务表现 | 底层 SDK 能力 |
|---|---|---|
| AI 初筛 | 选候选人 → 实时看到 AI 输出 → 生成得分、建议、匹配点、风险点、追问问题 | `client.chat({transport:'agui'})` 归一事件流 |
| 招聘记忆（P2） | 保存一次岗位规则 → 换候选人/新会话初筛 → 规则仍生效，详情页显示记忆回执，可随时删除 | `client.memory.add/list/remove()` + AG-UI `memory` 事件 |
| 实时过程 | 右侧抽屉逐字显示文本；工具 / 引用 / 审批事件原样透传，Webhook 到达后补上真实用量 | `text / tool / sources / approval / memory / done` + Webhook 回写 `usage` |
| 业务落库 | 初筛结果写入候选人记录，页面状态从「待初筛」变「待决策」 | 客户系统自己的 JSON 存储 |
| 人工决策 | 进入面试 / 待定 / 淘汰；淘汰必须填审批意见二次确认 | 客户系统业务审批（不是 AI 工具审批） |
| 批量初筛 | 按岗位一键串行初筛全部候选人 | 多次 SDK 调用 + 独立 runId 订阅 |
| 回调对账 | AI-Server 的 `run.finished` 推回客户系统，运行记录显示「已收到」 | `client.webhook.handle()` 验签 + 幂等 |
| 接入自检 | 接入状态页展示 SDK 版本、鉴权模式、MCP 配置片段、Webhook 状态 | `health()` / `mcp.configFragment()` |

---

## 二、启动（照抄即可）

### 0. 前置

- Node.js ≥ 18
- AI-Server 已能启动（`npm --prefix server start`，健康检查 `http://127.0.0.1:3000/api/health` 返回 `ok:true`）
- 管理员账号密码在 `AI-Server/server/.env` 的 `ADMIN_USERNAME` / `ADMIN_PASSWORD`

### 1. 拿一个 API Key（AI-Server 侧，管理员操作）

```bash
cd /Users/zhangbaoyu/Desktop/ai智能体练习/AI-Server

# 1) 登录拿 session token（替换成你们的管理员账号密码）
TOKEN=$(curl -s http://127.0.0.1:3000/api/auth/login \
  -H 'Content-Type: application/json' \
  -d '{"username":"<管理员账号>","password":"<管理员密码>"}' \
  | python3 -c 'import sys,json; print(json.load(sys.stdin)["token"])')

# 2) 用这个 session token 签发 API Key（明文只返回这一次，立刻复制）
curl -s http://127.0.0.1:3000/api/keys \
  -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' \
  -d '{"name":"seed-pilot"}'
```

返回里的 `key` 字段就是 `sk-...`，下面要用。**不要用管理员密码当 API Key。**

### 2. 配置试点系统

```bash
cd demo/seed-pilot
cp .env.example .env
```

编辑 `.env`，至少填一行：

```bash
AI_SERVER_API_KEY=sk-刚才复制的key
```

`AI_SERVER_SESSION_TOKEN` 可以先不填；只有点页面上的「注册 Webhook」才需要。

> 本机要收 Webhook，还需要在 `AI-Server/server/.env` 临时打开：
> `WEBHOOK_ALLOW_PRIVATE=1`，然后**重启 AI-Server**。生产/公网部署不要开这个开关。

### 3. 启动

```bash
cd demo/seed-pilot
node server.cjs
```

浏览器打开 **http://127.0.0.1:3200/**。顶部徽章显示 `AI-Server 正常 · 招聘简历初筛` 就说明 SDK 已连通。

---

## 三、业务操作（给试点客户看的步骤）

1. **选岗位**：候选人库顶部下拉选「高级前端工程师」，列表只剩该岗位候选人。
2. **开始初筛**：点任意候选人行的「开始 AI 初筛」。右侧抽屉打开，实时显示事件流。
3. **看结果**：约几秒后流里出现 `[完成]`，结果卡片长出得分、建议、匹配点、风险点、建议追问，候选人状态变成「待决策」。
4. **做决策**：点「进入面试 / 标记待定 / 淘汰」。选「淘汰」必须填审批意见，点「确认淘汰」才会写库。
5. **批量跑**：选好岗位后点「对本岗位批量初筛」，系统串行给该岗位所有人跑初筛。
6. **看对账**：切到「AI 运行记录」，能看到每次 run 的状态、token 用量、Webhook 是否收到。
7. **注册回调**（可选）：切到「接入状态」→「注册 Webhook」，输入管理员 session token；再跑一次初筛，运行记录里 Webhook 列应变为「已收到」。
8. **演示会记事的初筛助手**：切到「招聘记忆」→ 选岗位 → 点「填入示例」→「让 AI 记住」。然后回候选人库，对**另一位候选人**发起一次全新初筛。抽屉里的「本轮记忆回执」应显示注入了该岗位规则；运行记录中的 `threadId` 与之前不同，证明规则跨会话生效。点规则旁「删除」后，下一轮不再注入。

> 记忆的事实来源是 AI-Server，不是试点本地 JSON。本地只保存「记忆 ID ↔ 岗位」的业务映射，避免 judge 改写句子后丢失岗位归属。

---

## 四、验收清单

- [ ] `/api/health` 返回 `ok:true`、`scenario=recruitment`
- [ ] 页面加载出 **3 个岗位 / 6 位候选人**
- [ ] 单次初筛能产生 0–100 分和 `advance/hold/reject` 建议
- [ ] 事件流里能看到逐字 `text` 和 `done`；Webhook 到达后追加 `[用量]` 与 `[Webhook]` 行
- [ ] 初筛完成后候选人状态从 `screening` 变 `review`
- [ ] 点「淘汰」不填意见会被拦截，填了才写库
- [ ] 注册 Webhook 后再跑一次，运行记录显示「已收到」，重复投递不会重复计数
- [ ] 保存岗位规则后，列表显示「生效中」；新一次初筛的记忆回执包含该规则 ID
- [ ] 对比两次初筛的 `threadId` 不同，但第二次仍注入第一次保存的规则
- [ ] 删除规则后，下一次初筛的注入 ID 列表不再包含该规则
- [ ] `lib/ai.cjs` 不直接请求 `/agui` 或 `/v1`，也不手写 SSE 解析；浏览器只请求试点自己的 `/api/*`

---

## 五、代码地图

```
demo/seed-pilot/
├── server.cjs              HTTP 服务、REST API、SSE 推送、Webhook 接收
├── lib/
│   ├── config.cjs          零依赖 .env 读取
│   ├── seed.cjs            3 岗位 + 6 候选人种子数据
│   ├── store.cjs           JSON 业务库（原子写）
│   └── ai.cjs              ★ 唯一调用 SDK 的地方：prompt / 事件流 / 结果归一
├── public/                 原生 HTML/CSS/JS 业务界面
├── data/pilot-store.json   运行时生成（删除即恢复种子数据）
└── .env.example            配置模板
```

SDK 入口：`client/node/index.cjs`。试点系统通过相对路径直接引用它，无需 npm 安装；后续 SDK 发 npm 包后，只需把 `lib/ai.cjs` 里的 `require(SDK_ENTRY)` 换成 `require('@yourco/ai-server-client')`。

---

## 六、排障

| 现象 | 原因 / 处理 |
|---|---|
| 顶部徽章「AI-Server 不可达」 | AI-Server 没启动，或 `AI_SERVER_URL` 写错 |
| 点初筛报 `MISSING_CREDENTIAL` | `.env` 没填 `AI_SERVER_API_KEY`，或没重启 demo |
| 报 `401 未登录` | API Key 无效 / 被吊销；重新签一个 |
| 报 `429 今日配额已用尽` | 管理员调大 `DAILY_TOKEN_LIMIT` 或换租户配额，明天 0 点自动恢复 |
| 事件流一直「初筛中」 | 看 AI-Server 控制台日志；模型超时会在服务端结束 run 并发 `failed` |
| Webhook 一直「未收到」 | ① 没注册；② `WEBHOOK_ALLOW_PRIVATE` 没开或没重启；③ `WEBHOOK_SECRET` 与注册返回的不一致 |
| 结果卡片提示「解析失败」 | 模型没按 JSON 输出；原始文本仍保留在流里，可人工复核，不用改代码 |
| `C-1001` 之类候选人重复跑 | 正常：每次 run 独立，最新一次结果覆盖候选人 `screening` 字段 |

---

## 七、边界说明

- 这是**单机试点 Demo**：业务数据存在本地 JSON，没有数据库、账号体系、计费和多实例。
- 招聘记忆当前跟随 API Key 绑定的服务端身份，试点内所有操作员共用记忆池；生产接入应传真实终端用户身份并补管理 API 的同等隔离。
- 演示的是**业务层审批**（淘汰二次确认）。AG-UI 的工具审批事件 SDK 也会透传到事件流，但要触发它需在 AI-Server 配 MCP 工具。
- SSO 是可选通道：配了 `AI_SSO_SECRET` 后 SDK 会用票据模式换 session，没配就走 API Key，不影响本 Demo。
- 本 Demo 不做标准 OIDC/SAML、不做在线升级——这些属于 P1/SaaS 层，跟试点业务闭环无关。
