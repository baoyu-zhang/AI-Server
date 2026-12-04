#!/usr/bin/env node
'use strict'

/**
 * 种子客户试点系统（星河人才 · 招聘初筛工作台）
 *
 * 这是「客户已有业务系统」的模拟：自己持有岗位 / 候选人数据，
 * 通过统一 SDK（client/node）调用 AI-Server 完成 AI 初筛，并把结果落回自己的业务库。
 * 业务代码不直接访问 /agui、不自己解析 SSE、不自己验 Webhook 签名。
 */
const http = require('node:http')
const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const { config, ROOT } = require('./lib/config.cjs')
const store = require('./lib/store.cjs')
const ai = require('./lib/ai.cjs')

store.init()

const PUBLIC_DIR = path.join(ROOT, 'public')
const sseClients = new Map()

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > 2 * 1024 * 1024) {
        reject(new Error('请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function jsonBody(buf) {
  if (!buf || !buf.length) return {}
  try {
    return JSON.parse(buf.toString('utf8'))
  } catch {
    return {}
  }
}

function broadcast(runId, payload) {
  const set = sseClients.get(runId)
  if (!set) return
  const line = `data: ${JSON.stringify(payload)}\n\n`
  for (const res of set) {
    try { res.write(line) } catch { /* 客户端已断开，清理在 close 事件里做 */ }
  }
}

function openSse(req, res, runId) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  })
  res.write(`data: ${JSON.stringify({ kind: 'hello', runId, at: Date.now() })}\n\n`)

  const run = store.findRun(runId)
  if (!run) {
    res.write(`data: ${JSON.stringify({ kind: 'status', status: 'not_found', runId })}\n\n`)
    res.end()
    return
  }
  // 晚加入的浏览器也能拿到已产生的内容
  for (const ev of run.events) {
    res.write(`data: ${JSON.stringify({ kind: 'sdk', runId, event: ev })}\n\n`)
  }
  res.write(`data: ${JSON.stringify({ kind: 'status', status: run.status, runId, result: run.result, error: run.error })}\n\n`)

  if (!setHas(runId)) sseClients.set(runId, new Set())
  sseClients.get(runId).add(res)

  const timer = setInterval(() => {
    try { res.write(': ping\n\n') } catch { /* noop */ }
  }, 15000)

  const cleanup = () => {
    clearInterval(timer)
    const set = sseClients.get(runId)
    if (set) {
      set.delete(res)
      if (!set.size) sseClients.delete(runId)
    }
  }
  req.on('close', cleanup)
  res.on('close', cleanup)

  if (run.status === 'done' || run.status === 'failed') {
    setTimeout(() => { try { res.end() } catch { /* noop */ } }, 200)
  }
}

function setHas(runId) {
  return sseClients.has(runId) && sseClients.get(runId).size > 0
}

function serveStatic(res, name) {
  const file = path.join(PUBLIC_DIR, path.basename(name))
  if (!fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return sendJson(res, 404, { error: 'not found' })
  }
  const ext = path.extname(file)
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.svg': 'image/svg+xml'
  }
  const body = fs.readFileSync(file)
  res.writeHead(200, {
    'Content-Type': types[ext] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-store'
  })
  res.end(body)
}

async function handleWebhook(raw, req, res) {
  const storedSecret = store.get().webhook?.secret || config.webhookSecret
  if (!storedSecret) {
    return sendJson(res, 401, { ok: false, error: '尚未注册 Webhook 或未配置 WEBHOOK_SECRET' })
  }
  try {
    const event = ai.getClient().webhook.handle(raw, req.headers['x-signature'], {
      deliveryId: req.headers['x-delivery-id'],
      eventHeader: req.headers['x-event'],
      secret: storedSecret
    })
    if (event.duplicate) {
      return sendJson(res, 200, { ok: true, duplicate: true, deliveryId: event.deliveryId })
    }

    const s = store.get()
    s.webhookEvents.unshift({
      id: event.deliveryId || randomUUID(),
      deliveryId: event.deliveryId || '',
      event: event.event,
      payload: event.payload,
      timestamp: event.timestamp,
      receivedAt: Date.now()
    })
    if (s.webhookEvents.length > 100) s.webhookEvents.length = 100

    if (event.event === 'run.finished' && event.payload?.runId) {
      const run = store.findRun(event.payload.runId)
      if (run) {
        run.webhookNotifiedAt = Date.now()
        // AG-UI 事件流本身不带 usage；Webhook 的 run.finished 携带真实 token 数，回写到这里
        if (!run.usage) {
          run.usage = {
            type: 'usage',
            inputTokens: Number(event.payload.inputTokens) || 0,
            outputTokens: Number(event.payload.outputTokens) || 0
          }
        }
        store.upsertRun(run)
        broadcast(run.id, {
          kind: 'sdk',
          runId: run.id,
          event: run.usage
        })
        broadcast(run.id, {
          kind: 'webhook',
          runId: run.id,
          event: 'run.finished',
          phase: event.payload.phase,
          deliveryId: event.deliveryId,
          at: Date.now()
        })
      }
    }
    if (event.event === 'approval.pending') {
      broadcast('__global__', { kind: 'webhook', event: 'approval.pending', payload: event.payload })
    }
    store.save()
    return sendJson(res, 200, { ok: true, deliveryId: event.deliveryId, event: event.event })
  } catch (err) {
    return sendJson(res, 401, { ok: false, error: err?.message || 'Webhook 验签失败' })
  }
}

async function route(req, res, url, raw) {
  const { pathname } = url
  const method = req.method || 'GET'
  const body = jsonBody(raw)

  if (method === 'GET' && pathname === '/') return serveStatic(res, 'index.html')
  if (method === 'GET' && (pathname === '/app.js' || pathname === '/style.css')) {
    return serveStatic(res, path.basename(pathname))
  }

  if (method === 'GET' && pathname === '/api/bootstrap') {
    const s = store.get()
    const memoryRules = await ai.listJobRules().catch(err => {
      console.warn('[pilot] 读取岗位记忆失败：', err.message)
      return []
    })
    return sendJson(res, 200, {
      jobs: s.jobs,
      candidates: s.candidates,
      runs: s.runs.slice(0, 30),
      webhookCount: s.webhookEvents.length,
      memoryRules,
      config: {
        baseUrl: config.baseUrl,
        tenantId: config.tenantId || '(默认租户)',
        authMode: config.apiKey ? 'apiKey' : config.ssoSecret ? 'ssoTicket' : 'none',
        sessionTokenConfigured: !!config.sessionToken,
        webhookRegistered: !!s.webhook,
        demoPort: config.port
      }
    })
  }

  if (method === 'GET' && pathname === '/api/health') {
    const remote = await ai.health()
    return sendJson(res, 200, {
      ok: true,
      pilot: 'seed-pilot',
      sdkEntry: path.resolve(ROOT, '../../client/node/index.cjs'),
      remote: {
        ok: remote?.ok !== false,
        ready: remote?.ready,
        build: remote?.build,
        scenario: remote?.scenario?.id || null,
        error: remote?.error || null
      }
    })
  }

  if (method === 'GET' && pathname === '/api/integration') {
    const s = store.get()
    return sendJson(res, 200, {
      sdk: {
        entry: path.resolve(ROOT, '../../client/node/index.cjs'),
        version: require(path.resolve(ROOT, '../../client/node/package.json')).version
      },
      baseUrl: config.baseUrl,
      tenantId: config.tenantId || '(默认租户)',
      authMode: config.apiKey ? 'apiKey' : config.ssoSecret ? 'ssoTicket' : 'none',
      chatTransport: 'agui（SDK 归一事件流）',
      webhook: s.webhook
        ? { id: s.webhook.id, url: s.webhook.url, events: s.webhook.events, secret: store.maskSecret(s.webhook.secret), registeredAt: s.webhook.registeredAt }
        : null,
      sso: {
        issuer: config.ssoIssuer || '(未配置)',
        configured: !!config.ssoSecret
      },
      mcpConfig: ai.configFragment(),
      aiHealth: await ai.health()
    })
  }

  if (method === 'GET' && pathname === '/api/memory/rules') {
    try {
      return sendJson(res, 200, { ok: true, data: await ai.listJobRules() })
    } catch (err) {
      return sendJson(res, 500, { ok: false, error: err?.message || String(err) })
    }
  }

  if (method === 'POST' && pathname === '/api/memory/rules') {
    try {
      const rule = await ai.addJobRule({ jobId: body.jobId, content: body.content })
      return sendJson(res, 200, { ok: true, data: rule })
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) })
    }
  }

  if (method === 'DELETE' && /^\/api\/memory\/rules\/[^/]+$/.test(pathname)) {
    const memoryId = decodeURIComponent(pathname.split('/').pop())
    try {
      return sendJson(res, 200, await ai.removeJobRule(memoryId))
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) })
    }
  }

  if (method === 'POST' && pathname === '/api/screen') {
    const candidateId = String(body.candidateId || '')
    const jobId = String(body.jobId || store.findCandidate(candidateId)?.jobId || '')
    if (!candidateId || !jobId) return sendJson(res, 400, { error: '缺少 candidateId / jobId' })
    let runId = ''
    void ai.runScreening({
      candidateId,
      jobId,
      operator: body.operator || '试点操作员',
      onCreated: (run) => { runId = run.id },
      emit: (e) => broadcast(e.runId || '__global__', e)
    })
    return sendJson(res, 200, { ok: true, runId, status: 'running' })
  }

  if (method === 'POST' && pathname === '/api/screen/batch') {
    const jobId = String(body.jobId || '')
    if (!jobId) return sendJson(res, 400, { error: '缺少 jobId' })
    const targets = store.get().candidates.filter(c => c.jobId === jobId && c.status !== 'interview')
    if (!targets.length) return sendJson(res, 200, { ok: true, runIds: [], message: '没有待初筛的候选人' })
    const operator = body.operator || '试点操作员'
    const runIds = targets.map(c => `RUN-BATCH-${Date.now()}-${c.id}`)
    // 串行跑，避免一次打满租户配额；浏览器通过各自的 runId 订阅进度
    void (async () => {
      for (const c of targets) {
        await ai.runScreening({ candidateId: c.id, jobId, operator, emit: (e) => broadcast(e.runId, e) })
      }
    })()
    return sendJson(res, 200, { ok: true, runIds, count: runIds.length })
  }

  if (method === 'GET' && /^\/api\/candidates\/[^/]+$/.test(pathname)) {
    const id = decodeURIComponent(pathname.split('/').pop())
    const candidate = store.findCandidate(id)
    if (!candidate) return sendJson(res, 404, { error: '候选人不存在' })
    return sendJson(res, 200, {
      candidate,
      job: store.findJob(candidate.jobId),
      runs: store.get().runs.filter(r => r.candidateId === id).slice(0, 20)
    })
  }

  if (method === 'GET' && /^\/api\/runs\/[^/]+\/stream$/.test(pathname)) {
    const runId = decodeURIComponent(pathname.split('/')[3])
    return openSse(req, res, runId)
  }

  if (method === 'GET' && /^\/api\/runs\/[^/]+$/.test(pathname)) {
    const runId = decodeURIComponent(pathname.split('/').pop())
    const run = store.findRun(runId)
    if (!run) return sendJson(res, 404, { error: '运行记录不存在' })
    return sendJson(res, 200, run)
  }

  if (method === 'POST' && pathname === '/api/decision') {
    const candidate = store.findCandidate(String(body.candidateId || ''))
    if (!candidate) return sendJson(res, 404, { error: '候选人不存在' })
    const decision = String(body.decision || '')
    if (!['advance', 'hold', 'reject'].includes(decision)) {
      return sendJson(res, 400, { error: 'decision 只能是 advance / hold / reject' })
    }
    if (decision === 'reject' && body.confirmed !== true) {
      return sendJson(res, 428, { needConfirm: true, message: '淘汰属于不可逆动作，请二次确认' })
    }
    const statusMap = { advance: 'interview', hold: 'hold', reject: 'rejected' }
    candidate.decision = {
      decision,
      operator: body.operator || '试点操作员',
      note: String(body.note || '').slice(0, 500),
      at: Date.now()
    }
    candidate.status = statusMap[decision]
    store.save()
    return sendJson(res, 200, { ok: true, candidateId: candidate.id, status: candidate.status })
  }

  if (method === 'POST' && pathname === '/api/webhook/register') {
    const token = String(body.sessionToken || config.sessionToken || '')
    if (!token) {
      return sendJson(res, 400, {
        error: '注册 Webhook 需要 session token（API Key 无权限）。请传入 sessionToken 或配置 AI_SERVER_SESSION_TOKEN'
      })
    }
    try {
      const reg = await ai.getClient().webhook.register({
        url: String(body.url || config.webhookUrl),
        events: ['run.finished', 'approval.pending'],
        sessionToken: token
      })
      store.get().webhook = { ...reg, registeredAt: Date.now() }
      store.save()
      return sendJson(res, 200, {
        ok: true,
        id: reg.id,
        url: reg.url,
        events: reg.events,
        secret: store.maskSecret(reg.secret),
        note: 'secret 已保存到 demo/data/pilot-store.json，仅显示脱敏值；明细页可查看投递记录'
      })
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err?.message || String(err) })
    }
  }

  if (method === 'GET' && pathname === '/api/webhook/events') {
    return sendJson(res, 200, { events: store.get().webhookEvents.slice(0, 50) })
  }

  if (method === 'POST' && pathname === '/webhooks/ai-server') {
    return handleWebhook(raw, req, res)
  }

  return sendJson(res, 404, { error: 'not found' })
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`)
    const raw = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : Buffer.alloc(0)
    await route(req, res, url, raw)
  } catch (err) {
    console.error('[pilot] 请求处理失败：', err)
    if (!res.headersSent) sendJson(res, 500, { error: err?.message || String(err) })
    else res.end()
  }
})

server.listen(config.port, '0.0.0.0', () => {
  console.log(`[seed-pilot] 试点系统已启动：http://127.0.0.1:${config.port}/`)
  console.log(`[seed-pilot] AI-Server：${config.baseUrl}  鉴权：${config.apiKey ? 'apiKey' : config.ssoSecret ? 'ssoTicket' : '未配置'}`)
  console.log(`[seed-pilot] Webhook：${config.webhookUrl}${store.get().webhook ? '（已注册）' : '（未注册）'}`)
  console.log('[seed-pilot] AI 调用统一走 client/node 的 createAiClient()')
})
