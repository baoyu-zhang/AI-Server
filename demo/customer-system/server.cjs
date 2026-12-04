#!/usr/bin/env node
/**
 * demo/customer-system/server.cjs —— 模拟客户系统的总装配。
 *
 * 分模块（modules/ 下各管一件事）：
 *   config.js         环境配置（密钥只从环境变量来，不硬编码）
 *   portal-session.js 客户门户自己的员工登录态（模拟客户已有登录系统）
 *   sso-client.js     SSO 免登录（签票）+ 双向单点登出（A: 登出票；B: 反通道回调）
 *   ai-client.js      用 API Key 调 AI-Server /v1（带会话历史）
 *   webhook-receiver.js 接收 webhook 推送（验签/幂等/轮询兜底）+ 注册
 *   mcp-tools.js      把客户能力暴露成 MCP 工具（AI 反向查询客户系统）
 *
 * 启动：
 *   AI_SERVER_API_KEY=sk-xxx \
 *   SSO_SECRET=<与 AI-Server SSO_ISSUERS 中同 iss 的 secret> \
 *   npm run demo:customer
 *
 * AI-Server 侧对应配置：
 *   SSO_ISSUERS='[{"iss":"oa","secret":"<同上>","logoutUrl":"http://127.0.0.1:3100/sso/logout-callback"}]'
 *   MCP_SERVERS='[{"name":"our-oa","transport":"http","url":"http://127.0.0.1:3100/mcp",
 *                 "headers":{"Authorization":"Bearer demo-token"},"enabled":true,
 *                 "requireApproval":"auto","allowTools":["queryEmployee","createTicket"]}]'
 *   demo 全是本机地址，要让 AI-Server 注册 webhook 需 WEBHOOK_ALLOW_PRIVATE=1（仅演示用）。
 */
const path = require('node:path')
const { requireFromServer } = require('./modules/deps')
const express = requireFromServer('express')
const config = require('./modules/config')
const portal = require('./modules/portal-session')
const ssoClient = require('./modules/sso-client')
const aiClient = require('./modules/ai-client')
const webhookReceiver = require('./modules/webhook-receiver')
const mcpTools = require('./modules/mcp-tools')

const app = express()
// verify 钩子保留原始字节：webhook/SSO 回调的 HMAC 验签必须覆盖"实际收到的字节"，
// 重新序列化的 JSON 差一个空格签名就对不上（req.rawBody 只在需要它的路由里用）
app.use(express.json({
  limit: '1mb',
  verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf) }
}))

// ===== 模块装配 =====
ssoClient.registerRouter(app)
webhookReceiver.registerRouter(app)
mcpTools.registerMcp(requireFromServer, app)

// ===== AI 问答（反方向 /v1） =====
app.post('/ask-ai', async (req, res) => {
  const question = String(req.body?.question || '').trim()
  const sessionId = String(req.body?.sessionId || 'demo-session').slice(0, 64)
  if (!question) return res.status(400).json({ error: '请输入问题' })
  const r = await aiClient.askAi(sessionId, question)
  if (r.status !== 200) return res.status(r.status).json({ error: r.error })
  res.json({ answer: r.answer, model: r.model, turns: r.turns })
})
app.post('/clear-chat', (req, res) => {
  aiClient.clearSession(String(req.body?.sessionId || 'demo-session').slice(0, 64))
  res.json({ ok: true })
})

// ===== MCP 工具清单（浏览自查） =====
app.get('/tools', (_req, res) => {
  res.json([
    { name: 'queryEmployee', description: '按姓名或工号查员工信息（只读）', approval: 'auto 策略下直接执行' },
    { name: 'createTicket', description: '新建工单（写操作）', approval: 'auto 策略下弹人工审批' }
  ])
})
app.get('/test/query', (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8').send(mcpTools.queryEmployees(req.query.keyword))
})

// ===== 首页：模块总览 + 各能力入口 =====
app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>客户系统 demo（分模块）</title>
<style>body{font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.8}
code{background:#f2f2f2;padding:2px 6px;border-radius:4px}li{margin:6px 0}
button{margin:4px 4px 4px 0}pre{white-space:pre-wrap;background:#fafafa;padding:12px;border-radius:8px}</style></head>
<body>
<h1>模拟客户系统（分模块 demo）</h1>
<p>本进程扮演"客户已有系统"，与 AI-Server（<code>${config.AI_SERVER_URL}</code>）之间演示全部四条集成通道。</p>
<h2>① SSO 免登录（客户 → AI-Server）</h2>
<p>用客户门户的员工身份签票换 AI-Server 会话：</p>
<p>
<button onclick="location.href='/portal/login?employee=E001'">以 张三(E001) 免登录进入 AI</button>
<button onclick="location.href='/portal/login?employee=E002'">以 李四(E002) 免登录进入 AI</button>
</p>
<h2>② 问 AI（客户 → AI-Server，/v1 + 会话历史）</h2>
<p><textarea id="q" rows="2" style="width:100%;box-sizing:border-box">杭州三日游计划</textarea>
<button id="ask">问 AI</button> <button id="clear">清空会话</button></p>
<pre id="ans"></pre>
<h2>③ Webhook 接收（AI-Server → 客户）</h2>
<p>登录后本 demo 会尝试把 <code>http://127.0.0.1:${config.PORT}/webhooks/ai-server</code> 注册给 AI-Server
（本机地址需要 AI-Server 开 <code>WEBHOOK_ALLOW_PRIVATE=1</code>，仅演示用）。
<a href="/webhooks/ai-server/events">查看已收到的事件</a> ·
<button id="selftest">自测一条合成事件（验证验签+幂等）</button></p>
<h2>④ MCP 工具（AI → 客户系统）</h2>
<p>AI-Server 配置 MCP_SERVERS 连 <code>/mcp</code> 后，可在 3000 聊天里问"查一下张三的工位"。</p>
<p><a href="/tools">查看暴露的工具</a> ·
<form action="/test/query" method="get" style="display:inline">
<input name="keyword" value="张三"><button type="submit">直接测只读工具</button></form></p>
<h2>⑤ 单点登出（双向）</h2>
<p>门户登出（方向 A：签登出票 → AI-Server 作废该用户全部 session）；
AI-Server 登出（方向 B：反通道 POST /sso/logout-callback → 门户清本地会话）。见"门户登录"后页面里的登出按钮。</p>
<pre id="log"></pre>
<script>
var sid = new URLSearchParams(location.search).get('sid') || 'demo-session'
async function post(url, body) {
  var r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  return r.json()
}
document.getElementById('ask').onclick = async function () {
  var el = document.getElementById('ans'); el.textContent = '思考中...'
  try { var d = await post('/ask-ai', { question: document.getElementById('q').value, sessionId: sid })
    el.textContent = d.answer || d.error || JSON.stringify(d) } catch (e) { el.textContent = String(e) }
}
document.getElementById('clear').onclick = async function () {
  await post('/clear-chat', { sessionId: sid })
  document.getElementById('ans').textContent = '已清空演示会话'
}
document.getElementById('selftest').onclick = async function () {
  var el = document.getElementById('log'); el.textContent = '发送中...'
  try { var d = await post('/webhooks/ai-server/self-test', {}); el.textContent = JSON.stringify(d) } catch (e) { el.textContent = String(e) }
}
</script>
</body></html>`)
})

app.listen(config.PORT, '0.0.0.0', () => {
  console.log(`[customer] 客户系统 demo 已启动：http://127.0.0.1:${config.PORT}/`)
  console.log(`[customer] 模块：SSO(${config.SSO_SECRET ? '已配密钥' : '未配 SSO_SECRET'}) / AI调用(${config.AI_SERVER_API_KEY ? '已配 Key' : '未配 AI_SERVER_API_KEY'}) / Webhook / MCP(Bearer ${config.MCP_TOKEN})`)
})
