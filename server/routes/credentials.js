/**
 * routes/credentials.js —— API Key 与 Webhook 管理路由
 *
 * 为什么从 index.js 抽出来：这两组各 3 个端点、依赖清晰（只需 requireAuth、凭证 store、recordAudit），
 * 是 index.js 里最安全的拆分起点。抽离后 index.js 只负责注册，依赖显式传入，
 * 不会出现「拆完发现某个闭包变量找不到」这种运行时才暴露的问题。
 *
 * 共同安全原则：管理操作只许 session 凭证（浏览器本人）。
 * 不允许用一把 key 去签发/吊销另一把 key——凭证自举意味着泄露一把 key 就能抹痕迹再签新 key；
 * Webhook 同理，泄露的 key 若改通知地址就能把事件导走，等于开一条数据外带通道。
 */
function registerCredentialRoutes(app, deps) {
  const { requireAuth, createApiKey, listApiKeys, revokeApiKey, recordAudit, WEBHOOK_EVENTS, addWebhook, listWebhooks, deleteWebhook, listDeliveries } = deps

  // ============ API Key 管理 ============
  // 签发：响应里的 key 是完整明文，只此一次。前端要提示用户立刻保存。
  app.post('/api/keys', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能用于管理其他 Key，请在网页登录后操作' })
    }
    try {
      const { key, record } = createApiKey(req.user.userId, req.body?.name)
      recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'apikey.create', target: record.keyPrefix, ip: req.ip })
      res.json({ ok: true, key, record })
    } catch (err) {
      console.error('签发 API Key 失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 列表：脱敏展示（前缀 + 用没用过 + 有没有吊销），永远不含明文和哈希
  app.get('/api/keys', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能用于管理其他 Key，请在网页登录后操作' })
    }
    res.json({ ok: true, data: listApiKeys(req.user.userId) })
  })

  // 吊销：立即失效（authenticateApiKey 看到 revoked_at 直接拒），无法恢复，只能重新签发
  app.post('/api/keys/:id/revoke', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能用于管理其他 Key，请在网页登录后操作' })
    }
    try {
      const ok = revokeApiKey(req.user.userId, req.params.id)
      if (!ok) return res.status(404).json({ error: 'Key 不存在或已吊销' })
      recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'apikey.revoke', target: req.params.id, ip: req.ip })
      res.json({ ok: true })
    } catch (err) {
      console.error('吊销 API Key 失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ============ Webhook 管理 ============
  // 注册：secret 只在这一次响应里出现，接收方要拿它校验请求签名
  app.post('/api/webhooks', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
    }
    try {
      const record = addWebhook(req.user.userId, req.body?.url, req.body?.events)
      recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'webhook.create', target: record.url, ip: req.ip })
      res.json({ ok: true, ...record }) // id/url/events/secret
    } catch (err) {
      // assertSafeUrl 抛的都是给用户看的文案，400 而不是 500
      res.status(400).json({ error: err.message })
    }
  })

  // 列表：不含 secret（接收方自己持有），只看地址、订阅事件、状态
  app.get('/api/webhooks', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
    }
    res.json({ ok: true, data: listWebhooks(req.user.userId), events: WEBHOOK_EVENTS })
  })

  // 投递历史：接收方排查"为什么没收到回调"的依据。归属校验在 listDeliveries 内
  // （webhook_id 必须属于当前用户，否则返回空数组而不是 404——不泄露他人 webhook 是否存在）
  app.get('/api/webhooks/:id/deliveries', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
    }
    res.json({ ok: true, data: listDeliveries(req.user.userId, req.params.id, req.query.limit) })
  })

  // 删除
  app.post('/api/webhooks/:id/delete', requireAuth, (req, res) => {
    if (req.user.authType !== 'session') {
      return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
    }
    try {
      const ok = deleteWebhook(req.user.userId, req.params.id)
      if (!ok) return res.status(404).json({ error: 'Webhook 不存在' })
      recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'webhook.delete', target: req.params.id, ip: req.ip })
      res.json({ ok: true })
    } catch (err) {
      res.status(500).json({ error: err.message })
    }
  })
}

module.exports = { registerCredentialRoutes }
