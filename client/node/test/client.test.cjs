'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const crypto = require('node:crypto')
const { createAiClient, signTicket, verifySignature, AiClientError } = require('../index.cjs')

let server
let baseUrl
let lastHeaders
let lastBody

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(body))
}

function writeSse(res, events) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' })
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`)
  res.write('data: [DONE]\n\n')
  res.end()
}

function readJson(req) {
  return new Promise(resolve => {
    let raw = ''
    req.on('data', chunk => { raw += chunk })
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')) } catch { resolve({}) }
    })
  })
}

test.before(async () => {
  server = http.createServer(async (req, res) => {
    lastHeaders = req.headers
    const url = new URL(req.url, 'http://localhost')
    if (req.method === 'GET' && url.pathname === '/api/health') {
      return json(res, 200, {
        ok: true, ready: true, build: { version: '1.0.0' }, scenario: 'recruitment',
        tenantMode: { mode: 'header' }, modelEndpoint: { endpoint: 'official' }
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      return json(res, 200, { ok: true, user: { username: 'tester', role: 'user' } })
    }
    if (req.method === 'GET' && url.pathname === '/api/models') {
      return json(res, 200, { ok: true, data: [{ id: 'deepseek-chat' }] })
    }
    if (req.method === 'GET' && url.pathname === '/api/usage') {
      return json(res, 200, {
        ok: true,
        detail: [{ model: 'deepseek-chat', inputTokens: 10, outputTokens: 20 }],
        summary: { totalTokens: 30, costCNY: 0.01 },
        quota: { used: 30, limit: 1000, remaining: 970 },
        tenantQuota: { used: 300, limit: 5000, remaining: 4700 },
        limit: url.searchParams.get('limit')
      })
    }
    if (req.method === 'GET' && url.pathname === '/api/mcp') {
      return json(res, 200, { ok: true, servers: [], tools: [] })
    }
    if (req.method === 'GET' && url.pathname === '/api/unauthorized') {
      return json(res, 401, { error: { message: '未登录，请先登录', code: 'UNAUTHORIZED' } })
    }
    if (req.method === 'GET' && url.pathname === '/api/rate') {
      return json(res, 429, { error: { message: '慢一点', code: 'RATE_LIMITED' } })
    }
    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      lastBody = await readJson(req)
      if (lastBody.stream) {
        return writeSse(res, [
          { id: 'chatcmpl-1', model: 'deepseek-chat', choices: [{ index: 0, delta: { content: '你' }, finish_reason: null }] },
          { id: 'chatcmpl-1', model: 'deepseek-chat', choices: [{ index: 0, delta: { content: '好' }, finish_reason: null }] },
          { id: 'chatcmpl-1', model: 'deepseek-chat', choices: [], usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 } },
          { id: 'chatcmpl-1', model: 'deepseek-chat', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }
        ])
      }
      return json(res, 200, {
        id: 'chatcmpl-2', model: 'deepseek-chat',
        choices: [{ index: 0, message: { role: 'assistant', content: '完整回答' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 }
      })
    }
    if (req.method === 'POST' && url.pathname === '/agui') {
      lastBody = await readJson(req)
      return writeSse(res, [
        { type: 'CUSTOM', name: 'memory_context', value: { injectedIds: [7, 8], stats: { total: 2, core: 0, retrieved: 2, degraded: false, bm25: false } } },
        { type: 'TEXT_MESSAGE_CONTENT', messageId: 'm1', delta: '收到' },
        { type: 'TOOL_CALL_START', toolCallId: 'tc1', toolName: 'search_kb' },
        { type: 'TOOL_CALL_ARGS', toolCallId: 'tc1', delta: '{"q":"x"}' },
        { type: 'TOOL_CALL_END', toolCallId: 'tc1' },
        { type: 'STATE_DELTA', delta: [{ op: 'add', path: '/sources/-', value: { title: '手册' } }] },
        { type: 'RUN_FINISHED', threadId: 'thread-1', runId: 'run-1', outcome: { type: 'interrupt', interrupts: [
          { id: 'interrupt:tc2', metadata: { toolName: 'delete_doc', input: { id: 7 } } }
        ] } }
      ])
    }
    // 记忆管理端点（mock：只记录调用，返回固定结构）
    if (url.pathname.startsWith('/api/memory')) {
      if (req.method === 'GET' && url.pathname === '/api/memory') return json(res, 200, { ok: true, data: [{ id: 1, content: '偏好简洁' }] })
      if (req.method === 'GET' && url.pathname === '/api/memory/stats') return json(res, 200, { ok: true, total: 1, cap: 50 })
      if (req.method === 'GET' && url.pathname === '/api/memory/history') return json(res, 200, { ok: true, data: [] })
      if (req.method === 'GET' && url.pathname === '/api/memory/export') return json(res, 200, { ok: true, version: 1, data: [] })
      if (req.method !== 'GET') {
        lastBody = await readJson(req)
        if (req.method === 'PATCH') return json(res, 200, { ok: true, id: Number(url.pathname.split('/').pop()), ...lastBody })
        if (req.method === 'DELETE') return json(res, 200, { ok: true })
        return json(res, 200, { ok: true, operation: 'ADD', id: 2, ...lastBody })
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/sso') {
      lastBody = await readJson(req)
      return json(res, 200, { ok: true, token: 'session-from-ticket', user: { userId: 'u1', username: 'sso-oa-emp-1', role: 'user' }, created: true })
    }
    if (req.method === 'POST' && url.pathname === '/api/auth/sso/logout') {
      return json(res, 200, { ok: true, revoked: 1 })
    }
    if (req.method === 'GET' && url.pathname === '/api/webhooks') {
      return json(res, 200, { ok: true, data: [{ id: 'wh1', url: 'https://oa.example.com/hooks' }] })
    }
    if (req.method === 'POST' && url.pathname === '/api/webhooks') {
      return json(res, 200, { ok: true, id: 'wh1', secret: 'whsec' })
    }
    if (req.method === 'GET' && url.pathname === '/api/webhooks/wh1/deliveries') {
      return json(res, 200, { ok: true, data: [] })
    }
    return json(res, 404, { error: { message: 'not found' } })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  baseUrl = `http://127.0.0.1:${server.address().port}`
})

test.after(async () => {
  await new Promise(resolve => server.close(resolve))
})

function client(extra = {}) {
  return createAiClient({
    baseUrl,
    tenantId: 'acme',
    auth: { mode: 'apiKey', credential: 'sk-test-123' },
    ...extra
  })
}

test('health 是公开端点，chat 自动带 Bearer 与租户头', async () => {
  const c = client()
  const health = await c.health()
  assert.equal(health.ok, true)
  assert.equal(lastHeaders.authorization, undefined)

  await c.me()
  assert.equal(lastHeaders.authorization, 'Bearer sk-test-123')
  assert.equal(lastHeaders['x-tenant-id'], 'acme')
})

test('/v1 流式输出归一为 text / usage / done', async () => {
  const c = client()
  const events = []
  for await (const event of c.chat({ messages: [{ role: 'user', content: '你好' }] })) events.push(event)
  assert.deepEqual(events.map(e => e.type), ['text', 'text', 'usage', 'done'])
  assert.equal(events.map(e => e.delta).join(''), '你好')
  assert.equal(events.find(e => e.type === 'usage').totalTokens, 5)
  assert.equal(events.find(e => e.type === 'done').finishReason, 'stop')
  assert.equal(lastBody.x_session_id, undefined)
})

test('/v1 非流式通过 chatText 返回纯文本', async () => {
  const c = client({ chat: { sessionId: 'order-1' } })
  const text = await c.chatText({ messages: [{ role: 'user', content: 'hi' }], stream: false })
  assert.equal(text, '完整回答')
  assert.equal(lastBody.x_session_id, 'order-1')
})

test('/agui 归一为 text / tool / sources / approval / done，并透传 resume', async () => {
  const c = client({ chat: { transport: 'agui' } })
  const events = []
  for await (const event of c.chat({
    messages: [{ role: 'user', content: '查一下' }],
    threadId: 'thread-1',
    resume: [{ interruptId: 'interrupt:tc2', status: 'resolved', payload: { approved: true } }]
  })) events.push(event)
  assert.ok(events.some(e => e.type === 'text' && e.delta === '收到'))
  assert.ok(events.some(e => e.type === 'tool' && e.phase === 'end' && e.name === 'search_kb' && e.args.q === 'x'))
  assert.ok(events.some(e => e.type === 'sources' && e.items[0].title === '手册'))
  assert.ok(events.some(e => e.type === 'approval' && e.id === 'interrupt:tc2' && e.toolName === 'delete_doc'))
  assert.equal(events.at(-1).type, 'done')
  assert.deepEqual(lastBody.resume, [{ interruptId: 'interrupt:tc2', status: 'resolved', payload: { approved: true } }])
})

test('Webhook 验签与 deliveryId 幂等去重', () => {
  const secret = 'whsec'
  const body = JSON.stringify({ event: 'run.finished', payload: { threadId: 't1' }, timestamp: 1 })
  const signature = 'sha256=' + crypto.createHmac('sha256', secret).update(body).digest('hex')
  const c = client({ webhook: { secret } })
  const first = c.webhook.handle(body, signature, { deliveryId: 'd1' })
  const second = c.webhook.handle(body, signature, { deliveryId: 'd1' })
  assert.equal(first.event, 'run.finished')
  assert.equal(first.duplicate, false)
  assert.equal(second.duplicate, true)
  assert.throws(() => c.webhook.handle(body, 'sha256=bad', { deliveryId: 'd2' }), AiClientError)
})

test('SSO 签票换 session，登出通知验签', async () => {
  const c = client({ sso: { issuer: 'oa', secret: 'sso-secret-32-bytes-long-value' } })
  const ticket = c.sso.ticket({ sub: 'emp-1', name: '张三' })
  const payload = JSON.parse(Buffer.from(ticket.split('.')[0], 'base64url').toString('utf8'))
  assert.equal(payload.iss, 'oa')
  assert.equal(payload.sub, 'emp-1')
  assert.ok(payload.jti)

  const result = await c.sso.login('emp-1', '张三')
  assert.equal(result.token, 'session-from-ticket')
  const exchanged = JSON.parse(Buffer.from(lastBody.ticket.split('.')[0], 'base64url').toString('utf8'))
  assert.equal(exchanged.sub, 'emp-1')
  assert.equal(exchanged.iss, 'oa')

  const logoutBody = JSON.stringify({ event: 'logout', sub: 'emp-1' })
  const signature = 'sha256=' + crypto.createHmac('sha256', 'sso-secret-32-bytes-long-value').update(logoutBody).digest('hex')
  assert.equal(c.sso.verifyLogout(logoutBody, signature).sub, 'emp-1')
  assert.equal(verifySignature(logoutBody, signature, 'sso-secret-32-bytes-long-value'), true)
  assert.equal(signTicket({ iss: 'oa' }, 'x').split('.').length, 2)
})

test('MCP 配置片段可用于 MCP_SERVERS', () => {
  const c = client({ mcp: { name: 'our-oa', url: 'https://oa.example.com/mcp', allowTools: ['queryEmployee'] } })
  const parsed = JSON.parse(c.mcp.configFragment())
  assert.equal(parsed[0].name, 'our-oa')
  assert.equal(parsed[0].transport, 'http')
  assert.deepEqual(parsed[0].allowTools, ['queryEmployee'])
  assert.match(c.mcp.envLine(), /^MCP_SERVERS=/)
})

test('HTTP 错误归一为带 code 的 AiClientError', async () => {
  const c = client()
  await assert.rejects(
    () => c.http.request('/api/unauthorized'),
    err => err instanceof AiClientError && err.status === 401 && err.code === 'UNAUTHORIZED'
  )
  await assert.rejects(
    () => c.http.request('/api/rate'),
    err => err instanceof AiClientError && err.status === 429 && err.code === 'RATE_LIMITED'
  )
})

test('AG-UI 的 memory_context 归一为统一 memory 事件，memoryUserId 透传 forwardedProps', async () => {
  const c = client({ chat: { transport: 'agui' } })
  const events = []
  for await (const e of c.chat({
    messages: [{ role: 'user', content: '你好' }],
    memoryUserId: 'candidate-1001'
  })) events.push(e)
  const mem = events.find(e => e.type === 'memory')
  assert.equal(mem.action, 'inject')
  assert.deepEqual(mem.injectedIds, [7, 8])
  assert.equal(mem.stats.total, 2)
  assert.equal(lastBody.forwardedProps.memoryUserId, 'candidate-1001')
})

test('client.memory 覆盖 list/add/update/remove/stats/history/export', async () => {
  const c = client()
  assert.equal((await c.memory.list()).data[0].content, '偏好简洁')
  assert.equal((await c.memory.stats()).cap, 50)
  assert.equal((await c.memory.add('只看重稳定性')).operation, 'ADD')
  assert.equal(lastBody.content, '只看重稳定性')
  assert.equal((await c.memory.update(3, { importance: 90 })).importance, 90)
  assert.equal((await c.memory.remove(3)).ok, true)
  assert.equal((await c.memory.history()).ok, true)
  assert.equal((await c.memory.export()).version, 1)
  assert.equal((await c.memory.reindex()).ok, true)
})

test('用量自查：API Key 可用，limit 透传', async () => {
  const c = client()
  const r = await c.usage({ limit: 5 })
  assert.equal(r.summary.totalTokens, 30)
  assert.equal(r.quota.remaining, 970)
  assert.equal(r.limit, '5')
  assert.equal(lastHeaders.authorization, 'Bearer sk-test-123')
  assert.equal((await c.usage()).limit, null)
})

test('Webhook 查询必须有 session：API Key 直接给出明确错误，传 sessionToken 可用', async () => {
  const c = client()
  await assert.rejects(
    () => c.webhook.list(),
    err => err instanceof AiClientError && err.code === 'SESSION_REQUIRED'
  )
  await assert.rejects(
    () => c.webhook.deliveries('wh1'),
    err => err instanceof AiClientError && err.code === 'SESSION_REQUIRED'
  )
  const list = await c.webhook.list({ sessionToken: 'session-token' })
  assert.equal(list.ok, true)
  assert.equal(lastHeaders.authorization, 'Bearer session-token')
  const d = await c.webhook.deliveries('wh1', { sessionToken: 'session-token', limit: 3 })
  assert.deepEqual(d.data, [])
  assert.equal(lastHeaders.authorization, 'Bearer session-token')
  // session 模式下用客户端自带凭证即可
  const c2 = client({ auth: { mode: 'session', credential: 'session-token' } })
  assert.equal((await c2.webhook.deliveries('wh1')).ok, true)
  assert.equal(lastHeaders.authorization, 'Bearer session-token')
})

test('API Key 不能注册 Webhook，必须显式传 session 凭证', async () => {
  const c = client()
  await assert.rejects(
    () => c.webhook.register({ url: 'https://oa.example.com/hooks' }),
    err => err instanceof AiClientError && err.code === 'SESSION_REQUIRED'
  )
  const result = await c.webhook.register({ url: 'https://oa.example.com/hooks', sessionToken: 'session-token' })
  assert.equal(result.secret, 'whsec')
  assert.equal(lastHeaders.authorization, 'Bearer session-token')
})
