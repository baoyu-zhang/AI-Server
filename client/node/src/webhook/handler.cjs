'use strict'

const { AiClientError } = require('../core/errors.cjs')
const { assertSignature, parseSignedJson, verifySignature } = require('../core/signature.cjs')

function sessionAuth(token) {
  if (!token) throw new AiClientError('Webhook 管理操作必须提供 session token（API Key 无权限）', {
    code: 'SESSION_REQUIRED',
    status: 403
  })
  return { mode: 'session', getHeader: () => `Bearer ${token}` }
}

function createWebhookApi(http, config) {
  const seen = new Map()
  const ttlMs = Number(config.webhook?.dedupeTtlMs) || 24 * 60 * 60 * 1000
  const maxSeen = Number(config.webhook?.maxSeen) || 10000

  function remember(deliveryId) {
    if (!deliveryId) return false
    const now = Date.now()
    for (const [key, expires] of seen) {
      if (expires <= now) seen.delete(key)
    }
    if (seen.has(deliveryId)) return true
    seen.set(deliveryId, now + ttlMs)
    if (seen.size > maxSeen) {
      const oldest = seen.keys().next().value
      if (oldest !== undefined) seen.delete(oldest)
    }
    return false
  }

  function verify(rawBody, signatureHeader, secret) {
    return verifySignature(rawBody, signatureHeader, secret || config.webhook?.secret)
  }

  function parse(rawBody, signatureHeader, options = {}) {
    const payload = parseSignedJson(rawBody, signatureHeader, options.secret || config.webhook?.secret)
    const deliveryId = String(options.deliveryId || payload.deliveryId || '')
    return {
      event: payload.event || options.eventHeader || '',
      payload: payload.payload || {},
      timestamp: payload.timestamp || 0,
      deliveryId
    }
  }

  function handle(rawBody, signatureHeader, options = {}) {
    const parsed = parse(rawBody, signatureHeader, options)
    const duplicate = remember(parsed.deliveryId)
    return { ...parsed, duplicate }
  }

  function expressHandler(onEvent, options = {}) {
    return async function webhookMiddleware(req, res) {
      const rawBody = req.body || req.rawBody
      if (!rawBody || !(Buffer.isBuffer(rawBody) || typeof rawBody === 'string')) {
        return res.status(400).json({ ok: false, error: '请使用 express.raw({type:"application/json"}) 挂载该路由，或用 req.rawBody 提供原始字节' })
      }
      try {
        const result = handle(rawBody, req.headers['x-signature'], {
          deliveryId: req.headers['x-delivery-id'],
          eventHeader: req.headers['x-event'],
          secret: options.secret
        })
        if (result.duplicate) return res.status(200).json({ ok: true, duplicate: true })
        await onEvent(result)
        return res.status(200).json({ ok: true, deliveryId: result.deliveryId })
      } catch (err) {
        const status = err instanceof AiClientError && err.status ? err.status : 401
        return res.status(status).json({ ok: false, error: err.message })
      }
    }
  }

  async function register(options = {}) {
    const auth = options.auth || sessionAuth(options.sessionToken || config.auth?.credential)
    if (config.auth?.mode !== 'session' && !options.sessionToken) {
      // 交给服务端判定更准确；这里只做显式提示，避免把 API Key 误当成可用凭证
      if (!options.auth) {
        throw new AiClientError('注册 Webhook 需要 session 凭证，请传 sessionToken 或把 auth.mode 设为 session', {
          code: 'SESSION_REQUIRED',
          status: 403
        })
      }
    }
    return http.request('/api/webhooks', {
      method: 'POST',
      auth,
      retry: false,
      body: {
        url: options.url,
        events: options.events || ['run.finished', 'approval.pending']
      }
    })
  }

  /**
   * Webhook 查询必须带 session 凭证（服务端按 authType 拒绝 API Key）。
   * 以前 list/deliveries 默认 auth=undefined，请求不带 Authorization → 必然 401；
   * 现在和 register 同口径：显式 sessionToken / session 或 ssoTicket 模式的 auth 都可用，
   * 其余模式直接给出清晰错误，而不是让服务端回一句含糊的 403。
   */
  function queryAuth(options = {}) {
    if (options.auth) return options.auth
    if (options.sessionToken) return sessionAuth(options.sessionToken)
    const mode = config.auth?.mode
    if (mode === 'session' || mode === 'ssoTicket') return config.auth
    throw new AiClientError('查询 Webhook 需要 session 凭证（API Key 无权限），请传 sessionToken 或把 auth.mode 设为 session', {
      code: 'SESSION_REQUIRED',
      status: 403
    })
  }

  async function list(options = {}) {
    const auth = queryAuth(typeof options === 'function' || options?.getHeader ? { auth: options } : options)
    return http.request('/api/webhooks', { method: 'GET', auth, retry: false })
  }

  async function deliveries(webhookId, options = {}) {
    const auth = queryAuth(options)
    const limit = Number(options.limit) || 20
    return http.request(`/api/webhooks/${encodeURIComponent(webhookId)}/deliveries?limit=${limit}`, {
      method: 'GET',
      auth,
      retry: false
    })
  }

  return { verify, parse, handle, expressHandler, register, list, deliveries, assertSignature }
}

module.exports = { createWebhookApi, sessionAuth }
