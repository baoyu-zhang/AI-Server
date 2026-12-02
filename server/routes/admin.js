/**
 * routes/admin.js —— 平台管理员路由（用户 / 配额 / 审计 / 用量）
 *
 * 从 index.js 抽出。依赖显式注入：requireAuth、requireAdmin、db、setUserQuota、recordAudit。
 * 全部端点要求 authType === 'session'——admin 的 API key 泄露不能变成"改别人限额"的钥匙。
 *
 * 注意这些路由都在默认租户上下文里操作（tenant-admin-routes.js 的 requireDefaultTenant
 * 另行把关租户管理），底座的 index.js 保留挂载点与中间件顺序不变。
 */
const { parsePageQuery, pageMeta } = require('../pagination')
const { getRunObservability } = require('../usage-store')
const { getRerankStatus, describeEmbeddingMode } = require('../rag-vector')
const { runEval: runFallbackEval, save: saveFallbackEval } = require('../eval/fallback_eval')

function registerAdminRoutes(app, deps) {
  const { requireAuth, requireAdmin, db, setUserQuota, recordAudit } = deps

  // 用户列表：含每人用量汇总（JOIN 一次拿齐，前端管理页一屏看完）
  app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    try {
      // LEFT JOIN：没用过模型的人也要出现在列表里（内连接会把他们藏掉）
      const rows = db.prepare(`
        SELECT u.id, u.username, u.role, u.created_at AS createdAt, u.quota_daily AS quotaDaily,
               u.disabled AS disabled, -- P2：前端「停用/启用」按钮的状态来源（db.js 第 4 次迁移追加的列）
               COUNT(mu.run_id) AS runs,
               COALESCE(SUM(mu.total_tokens), 0) AS totalTokens
        FROM users u
        LEFT JOIN model_usage mu ON mu.user_id = u.id
        GROUP BY u.id
        ORDER BY u.created_at ASC
      `).all()
      res.json({ ok: true, data: rows })
    } catch (err) {
      console.error('读取用户列表失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 设置用户每日 Token 配额（P0 配额的管理入口）。
  // body: { quotaDaily: number | null } —— 数字 = 覆盖全局默认；null = 恢复跟全局走。
  app.patch('/api/admin/users/:id/quota', requireAuth, requireAdmin, (req, res) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    try {
      const { quotaDaily } = req.body || {}
      if (quotaDaily !== null && quotaDaily !== undefined && (!Number.isFinite(Number(quotaDaily)) || Number(quotaDaily) < 0)) {
        return res.status(400).json({ error: 'quotaDaily 必须是非负数字或 null（null = 跟全局默认）' })
      }
      const ok = setUserQuota(req.params.id, quotaDaily)
      if (!ok) return res.status(404).json({ error: '用户不存在' })
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'admin.set_quota',
        target: req.params.id, detail: { quotaDaily: quotaDaily ?? null }
      })
      res.json({ ok: true, quotaDaily: quotaDaily ?? null })
    } catch (err) {
      console.error('设置配额失败', err)
      res.status(400).json({ error: err.message })
    }
  })

  // 全局审计：admin 看所有人的记录（对比 /api/audit 只看自己）。
  // 不复用 listAudit：它的 WHERE 是 user_id = ?（传 null 恒假）+ actor 匹配，
  // 语义就是"查某个人"，硬塞 null 会静默返回空列表——宁可这里写一条明确的 SQL。
  // 分页与 /api/audit 同一套约定：?page= 进分页模式，?limit= 保持旧模式。
  // 全局审计是全平台共用一张表，增长最快，恰恰是最需要分页而不是 limit 截断的视图。
  app.get('/api/admin/audit', requireAuth, requireAdmin, (req, res) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    try {
      if (req.query.page !== undefined) {
        const { page, pageSize, offset } = parsePageQuery(req.query, { defaultSize: 20, maxSize: 200 })
        const total = db.prepare('SELECT COUNT(*) AS n FROM audit_log').get().n
        const data = db.prepare(`
          SELECT id, user_id AS userId, actor, action, target, detail, ip, created_at AS createdAt
          FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?
        `).all(pageSize, offset)
        return res.json({ ok: true, data, page: pageMeta(total, page, pageSize) })
      }
      const n = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
      const data = db.prepare(`
        SELECT id, user_id AS userId, actor, action, target, detail, ip, created_at AS createdAt
        FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(n)
      res.json({ ok: true, data })
    } catch (err) {
      console.error('读取全局审计失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 全局用量汇总：全体 token 消耗 + 按模型拆分（成本视角从"人"切到"账"）
  app.get('/api/admin/usage', requireAuth, requireAdmin, (req, res) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    try {
      const totals = db.prepare(`
        SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS inputTokens,
               COALESCE(SUM(output_tokens), 0) AS outputTokens,
               COALESCE(SUM(total_tokens), 0) AS totalTokens
        FROM model_usage
      `).get()
      const byModel = db.prepare(`
        SELECT model, COUNT(*) AS runs,
               COALESCE(SUM(input_tokens), 0) AS inputTokens,
               COALESCE(SUM(output_tokens), 0) AS outputTokens
        FROM model_usage GROUP BY model ORDER BY SUM(total_tokens) DESC
      `).all()
      res.json({ ok: true, totals, byModel })
    } catch (err) {
      console.error('读取全局用量失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 线上观测指标：近 7 天聚合 + 底座能力状态（给运维/产品看板用）
  // ?days=N 可指定回溯天数（默认 7，上限 30）
  app.get('/api/admin/stats', requireAuth, requireAdmin, (req, res) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    try {
      const days = Math.min(Math.max(Number(req.query.days) || 7, 1), 30)
      res.json({
        ok: true,
        observability: getRunObservability(days),
        rerank: getRerankStatus(),
        embedding: describeEmbeddingMode(),
        timestamp: Date.now()
      })
    } catch (err) {
      console.error('读取观测指标失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 上下文裁剪降级的 A/B 评测（Phase 3）：管理台点一下就跑，结果留档到 eval/results/。
  // 口径必须如实：这是「早期硬事实 + 低分 RAG 填充」的定向事故形态评测，
  // 不是泛化准确率，也不是模型降级（换模型）的评测。
  // 只接受网页 session：admin 的 API Key 不该能触发计算密集的评测端点。
  app.get('/api/admin/eval/fallback', requireAuth, requireAdmin, (req, res) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    try {
      // tag 会拼进文件名，白名单收紧到字母数字/下划线/短横线，防路径穿越
      const tag = String(req.query.tag || 'live').replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || 'live'
      const report = runFallbackEval(tag)
      const file = saveFallbackEval(report, tag)
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'admin.eval_fallback',
        target: tag, detail: { baselineRate: report.summary.baselineRate, candidateRate: report.summary.candidateRate }
      })
      res.json({ ok: true, report, file })
    } catch (err) {
      console.error('裁剪降级评测失败', err)
      res.status(500).json({ error: err.message })
    }
  })
}

module.exports = { registerAdminRoutes }
