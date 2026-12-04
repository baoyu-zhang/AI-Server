/**
 * modules/webhook-receiver.js —— 接收 AI-Server 的 webhook 推送（方向：AI-Server → 客户）。
 *
 * 三个要点：
 * ① 验签：X-Signature: sha256=<HMAC-SHA256(原始字节)>，密钥是注册 webhook 时返回的 secret——
 *    必须用 express.raw 拿原始字节，重新序列化的 JSON 差一个空格签名就对不上；
 * ② 幂等去重：v2 起 X-Delivery-Id 是 deliveryId，重试会重发同一字节——按它去重，
 *    收过直接返回 200（不返回错误，否则 AI-Server 会白重试满 5 次）；
 * ③ 轮询兜底：webhook 是"尽力而为"，可靠性要求高的场景用
 *    GET /api/threads/:id/messages 轮询（demo 里给出函数，客户按需接）。
 */
const crypto = require('node:crypto')
const { requireFromServer } = require('./deps')
const express = requireFromServer('express') // demo 复用 server/node_modules
const config = require('./config')

let webhookSecret = ''      // 注册成功后保存，验签用（真实项目要持久化）
const received = []         // 收到的事件（演示用，上限 50 条）
const seenDeliveryIds = new Set() // 幂等去重

/** 注册 webhook：管理操作要求 session 凭证——SSO 登录拿到的 token 正是 session，直接可用 */
async function registerWithAiServer(aiToken, url) {
  const r = await fetch(`${config.AI_SERVER_URL}/api/webhooks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${aiToken}` },
    body: JSON.stringify({ url, events: ['run.finished', 'approval.pending'] })
  })
  const data = await r.json().catch(() => ({}))
  if (r.ok && data.secret) {
    webhookSecret = data.secret
    return { ok: true, id: data.id }
  }
  // 常见失败：demo 地址是 127.0.0.1，被 AI-Server 的 SSRF 防护拦（默认拒绝内网地址）
  return { ok: false, status: r.status, error: data?.error || `注册返回 ${r.status}` }
}

function verifySignature(rawBody, signatureHeader) {
  if (!webhookSecret) return false
  const expected = 'sha256=' + crypto.createHmac('sha256', webhookSecret).update(rawBody).digest('hex')
  // 长度不一致时 timingSafeEqual 会抛异常，先比长度再比字节
  const a = Buffer.from(signatureHeader || '')
  const b = Buffer.from(expected)
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function registerRouter(app) {
  const router = express.Router()

  // 接收推送：验签 → 幂等去重 → 落地
  // 原始字节来自 server.cjs 的 express.json verify 钩子（req.rawBody），签名覆盖原始字节
  router.post('/webhooks/ai-server', (req, res) => {
    const raw = req.rawBody
    if (!raw) return res.status(400).json({ error: '缺少请求体' })
    const deliveryId = String(req.headers['x-delivery-id'] || '')
    if (!verifySignature(raw, req.headers['x-signature'])) {
      console.warn('[webhook-receiver] 签名校验失败，拒绝')
      return res.status(401).json({ error: '签名校验失败' })
    }
    if (deliveryId && seenDeliveryIds.has(deliveryId)) {
      console.log(`[webhook-receiver] 重复投递 ${deliveryId.slice(0, 8)}…，幂等返回 200`)
      return res.status(200).json({ ok: true, dedup: true })
    }
    if (deliveryId) seenDeliveryIds.add(deliveryId)
    let event
    try { event = JSON.parse(raw.toString('utf8')) } catch { return res.status(400).json({ error: '事件体不可解析' }) }
    received.push({ deliveryId, event: event.event, payload: event.payload, at: new Date().toISOString() })
    if (received.length > 50) received.shift()
    console.log(`[webhook-receiver] 收到 ${event.event}（deliveryId=${deliveryId.slice(0, 8)}…）`)
    res.json({ ok: true })
  })

  // 查看已收到的事件（浏览器/命令行排查看这里）
  router.get('/webhooks/ai-server/events', (_req, res) => {
    res.json({ ok: true, secretConfigured: Boolean(webhookSecret), data: received })
  })

  // 演示辅助：没有真实对话事件时，用一条合成事件验证验签/幂等链路
  router.post('/webhooks/ai-server/self-test', express.json(), (req, res) => {
    if (!webhookSecret) return res.status(503).json({ error: '尚未注册 webhook（先完成 SSO 登录并注册）' })
    const body = JSON.stringify({ event: 'run.finished', payload: { threadId: 'self-test', note: req.body?.note || '合成事件' }, timestamp: Date.now() })
    const signature = 'sha256=' + crypto.createHmac('sha256', webhookSecret).update(body).digest('hex')
    const deliveryId = crypto.randomUUID()
    // 本机自调：等价于 AI-Server 真实推送的字节形态
    fetch(`http://127.0.0.1:${config.PORT}/webhooks/ai-server`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Event': 'run.finished', 'X-Signature': signature, 'X-Delivery-Id': deliveryId },
      body
    }).then(async r => res.json({ ok: true, simulated: true, receiverStatus: r.status, deliveryId }))
      .catch(err => res.status(502).json({ error: err?.message }))
  })

  app.use(router)
}

/** 轮询兜底（演示函数）：可靠性要求高的场景不依赖 webhook，直接拉会话消息 */
async function pollThreadMessages(aiToken, threadId) {
  const r = await fetch(`${config.AI_SERVER_URL}/api/threads/${encodeURIComponent(threadId)}/messages`, {
    headers: { Authorization: `Bearer ${aiToken}` }
  })
  return { status: r.status, data: await r.json().catch(() => ({})) }
}

function isSecretConfigured() {
  return Boolean(webhookSecret)
}

module.exports = { registerRouter, registerWithAiServer, pollThreadMessages, isSecretConfigured }
