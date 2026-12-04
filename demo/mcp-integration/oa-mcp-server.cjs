#!/usr/bin/env node
/**
 * 最小客户侧 MCP Server（Streamable HTTP / 无状态）
 *
 * 模拟一个客户已有的 OA 系统，暴露两个工具：
 *   queryEmployee  只读，auto 策略下直接执行
 *   createTicket   写操作，auto 策略下会弹人工审批
 *
 * 同时演示反方向：客户系统怎么调用我们的 AI-Server（POST /ask-ai → /v1/chat/completions）。
 *
 * 依赖直接复用 ../../server/node_modules，不需要额外 npm install。
 * 日志可以写 stdout（只有 stdio 传输才必须写 stderr）。
 */
const path = require('node:path')
const { createRequire } = require('node:module')
const requireFromServer = createRequire(path.join(__dirname, '../../server/package.json'))

const { McpServer } = requireFromServer('@modelcontextprotocol/sdk/server/mcp.js')
const { StreamableHTTPServerTransport } = requireFromServer('@modelcontextprotocol/sdk/server/streamableHttp.js')
const { createMcpExpressApp } = requireFromServer('@modelcontextprotocol/sdk/server/express.js')
const { z } = requireFromServer('zod')

const TOKEN = process.env.MCP_TOKEN || 'demo-token'
const PORT = Number(process.env.MCP_DEMO_PORT) || 3100
const AI_SERVER_URL = process.env.AI_SERVER_URL || 'http://127.0.0.1:3000'
const AI_SERVER_API_KEY = process.env.AI_SERVER_API_KEY || 'sk-371798984369785893ff24bad0b62a85e3a5dff6faf81f9fad7eee42adbf1a63'

// demo 专用：内存里按会话保存多轮消息。真实项目里应由客户前端或我们的 threads-store
// 承担历史；这里只演示“追问必须把历史 messages 一起带上”这一件事。
const conversations = new Map()
const MAX_DEMO_TURNS = 10

const app = createMcpExpressApp({ host: '0.0.0.0' })

// 我们这边的 MCP 客户端会把 headers.Authorization 原样带过来
app.use('/mcp', (req, res, next) => {
  if (req.get('authorization') !== `Bearer ${TOKEN}`) {
    return res.status(401).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'unauthorized' },
      id: null
    })
  }
  next()
})

const EMPLOYEES = [
  { id: 'E001', name: '张三', dept: '研发部', seat: 'A-101' },
  { id: 'E002', name: '李四', dept: '财务部', seat: 'B-203' }
]

function queryEmployees(keyword) {
  const k = String(keyword || '').trim()
  const rows = EMPLOYEES.filter(e => e.name.includes(k) || e.id.includes(k))
  return rows.length ? JSON.stringify(rows, null, 2) : `未找到匹配 ${k} 的员工`
}

function buildServer() {
  const server = new McpServer({ name: 'demo-oa', version: '1.0.0' })

  server.registerTool('queryEmployee', {
    title: '查员工',
    description: '按姓名或工号查员工信息（只读演示）',
    inputSchema: { keyword: z.string().describe('姓名或工号') },
    annotations: { readOnlyHint: true }
  }, async ({ keyword }) => {
    return { content: [{ type: 'text', text: queryEmployees(keyword) }] }
  })

  server.registerTool('createTicket', {
    title: '创建工单',
    description: '在 OA 里新建一条工单（写操作演示，会走审批）',
    inputSchema: {
      title: z.string().describe('工单标题'),
      detail: z.string().describe('工单详情')
    },
    annotations: { destructiveHint: true }
  }, async ({ title, detail }) => {
    const id = `T-${Date.now()}`
    return { content: [{ type: 'text', text: `已创建工单 ${id}：${title} / ${detail}` }] }
  })

  return server
}

// 浏览器打开根路径时给个说明页：3100 不是聊天界面，只是客户侧 MCP 服务
app.get('/', (_req, res) => {
  res.type('html').send(`<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><title>客户侧 MCP Server demo</title>
<style>body{font-family:system-ui,sans-serif;max-width:720px;margin:40px auto;padding:0 20px;line-height:1.7}code{background:#f2f2f2;padding:2px 6px;border-radius:4px}li{margin:8px 0}</style>
</head>
<body>
<h1>客户侧 MCP Server（demo）</h1>
<p>这里不是聊天页面。3100 只是模拟“客户已有系统”，真正的 AI 对话请打开 <a href="http://localhost:3000">http://localhost:3000</a>。</p>
<ul>
<li>MCP 端点：<code>POST /mcp</code>，需要 <code>Authorization: Bearer demo-token</code>；浏览器直接 GET 不会返回 JSON。</li>
<li>验证接入：在项目根目录运行 <code>npm run demo:mcp:verify</code>。</li>
<li>在聊天里用：用 <code>MCP_CONFIG_FILE=demo/mcp-integration/mcp-config.json npm start</code> 启动主服务，再去 3000 页面提问。</li>
</ul>
<p><a href="/tools">查看本服务暴露的工具（JSON）</a></p>
<form action="/test/query" method="get">
<label>测试只读工具 queryEmployee：<input name="keyword" value="张三"></label>
<button type="submit">查询</button>
</form>

<h2>客户怎么用我们的 AI（反方向）</h2>
<p>客户页面把问题交给客户后端 <code>/ask-ai</code>，后端用 API Key 调我们 AI-Server 的 <code>/v1/chat/completions</code>，再把答案写回客户页面。请用 3000 管理页签发的 API Key 启动本 demo。</p>
<p>追问会自动带上本会话之前的历史（内存保存，重启服务就没）。<button id="clear" type="button">清空演示会话</button></p>
<textarea id="q" rows="3" style="width:100%;box-sizing:border-box">杭州三日游计划</textarea>
<button id="ask" type="button">问 AI</button>
<pre id="ans" style="white-space:pre-wrap"></pre>
<script>
var ansEl = document.getElementById('ans')
function show(text, turns) {
  ansEl.textContent = text + (turns ? '\n\n（本会话已记住 ' + turns + ' 轮）' : '')
}
document.getElementById('ask').onclick = async function () {
  var q = document.getElementById('q').value
  ansEl.textContent = '思考中...'
  try {
    var r = await fetch('/ask-ai', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: q })
    })
    var d = await r.json()
    show(d.answer || d.error || JSON.stringify(d), d.turns)
  } catch (e) {
    show(String(e), 0)
  }
}
document.getElementById('clear').onclick = async function () {
  await fetch('/clear-chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({})
  })
  show('已清空演示会话，下一轮会从零开始', 0)
}
</script>
</body>
</html>`)
})

app.get('/tools', (_req, res) => {
  res.json([
    { name: 'queryEmployee', description: '按姓名或工号查员工信息（只读）', approval: 'auto 策略下直接执行' },
    { name: 'createTicket', description: '新建工单（写操作）', approval: 'auto 策略下弹人工审批' }
  ])
})

app.get('/test/query', (req, res) => {
  res.set('Content-Type', 'text/plain; charset=utf-8').send(queryEmployees(req.query.keyword))
})

// 反方向：客户系统用 API Key 调我们的 AI-Server，走 OpenAI 兼容端点
app.post('/ask-ai', async (req, res) => {
  const question = String(req.body?.question || '').trim()
  const sessionId = String(req.body?.sessionId || 'demo-oa-session').slice(0, 64)
  if (!question) return res.status(400).json({ error: '请输入问题' })
  if (!AI_SERVER_API_KEY) {
    return res.status(503).json({ error: '未配置 AI_SERVER_API_KEY：先在 AI-Server 管理页签发 API Key，再带环境变量启动本 demo' })
  }

  // 关键：/v1 不会自己记历史，必须把之前的 messages 一起发过去
  const history = conversations.get(sessionId) || []
  const messages = [...history, { role: 'user', content: question }]

  try {
    const r = await fetch(`${AI_SERVER_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${AI_SERVER_API_KEY}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages,
        stream: false,
        x_session_id: sessionId
      })
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) {
      return res.status(r.status).json({ error: data?.error || `AI-Server 返回 ${r.status}` })
    }
    const answer = data?.choices?.[0]?.message?.content || ''
    const next = [...messages, { role: 'assistant', content: answer }].slice(-(MAX_DEMO_TURNS * 2))
    conversations.set(sessionId, next)
    res.json({ answer, model: data?.model || '', turns: Math.floor(next.length / 2) })
  } catch (err) {
    res.status(502).json({ error: `调用 AI-Server 失败：${err?.message || err}` })
  }
})

app.post('/clear-chat', (req, res) => {
  const sessionId = String(req.body?.sessionId || 'demo-oa-session').slice(0, 64)
  conversations.delete(sessionId)
  res.json({ ok: true })
})

app.post('/mcp', async (req, res) => {
  const server = buildServer()
  try {
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    await server.connect(transport)
    await transport.handleRequest(req, res, req.body)
    res.on('close', () => {
      transport.close()
      server.close()
    })
  } catch (err) {
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: '2.0',
        error: { code: -32603, message: err?.message || String(err) },
        id: null
      })
    }
  }
})

app.get('/mcp', (_req, res) => res.status(405).end())
app.delete('/mcp', (_req, res) => res.status(405).end())

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[demo-oa] MCP Server 已启动：http://127.0.0.1:${PORT}/mcp`)
  console.log(`[demo-oa] 令牌：Bearer ${TOKEN}`)
  console.log('[demo-oa] 工具：queryEmployee（只读）、createTicket（写，需审批）')
  console.log(`[demo-oa] 反向调用 AI-Server：${AI_SERVER_URL}/v1/chat/completions（API Key ${AI_SERVER_API_KEY ? '已配置' : '未配置，/ask-ai 会返回 503'}）`)
})
