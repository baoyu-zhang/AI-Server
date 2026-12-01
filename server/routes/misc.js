/**
 * routes/misc.js —— 运维与平台管理类读接口
 *
 * 从 index.js 抽出：审计查询、模型列表、MCP 状态、用量/配额、租户管理、
 * 管理员接口。这些路由的共同点是"底座能力的管理视图"，不参与聊天主链路。
 *
 * 依赖显式注入：requireAuth / requireAdmin / db / setUserQuota / recordAudit /
 * tenantAllowedModels 都是入口装配出来的句柄，反向 require 入口会成环。
 */
const { listAudit, listAuditPage } = require('../audit')
const { parsePageQuery, pageMeta } = require('../pagination')
const { listModels, DEFAULT_MODEL } = require('../models')
const { initMcp, listMcpServers } = require('../mcp-client')
const { listUsage, sumUsage } = require('../usage-store')
const { quotaSummary, checkTenantQuota } = require('../quota')
const { router: tenantAdminRouter, requireDefaultTenant } = require('../tenant-admin-routes')
const { registerAdminRoutes } = require('./admin')

function registerMiscRoutes(app, deps) {
  const { requireAuth, requireAdmin, db, setUserQuota, recordAudit, tenantAllowedModels } = deps

  // 审计查询：只返回自己的记录（管理员全局视图在管理员接口里）。
  // 两种模式：
  //   ?page=1&pageSize=20  → 分页模式：{ data, page:{total,totalPages,hasMore,...} }，前端翻页用；
  //   ?limit=30（或不传）  → 旧模式：只取最近 N 条，老调用方（eval 脚本）零改动。
  app.get('/api/audit', (req, res) => {
    try {
      if (req.query.page !== undefined) {
        const { page, pageSize, offset } = parsePageQuery(req.query, { defaultSize: 20, maxSize: 200 })
        const { rows, total } = listAuditPage(req.user.userId, req.user.username, offset, pageSize)
        return res.json({ ok: true, data: rows, page: pageMeta(total, page, pageSize) })
      }
      const data = listAudit(req.user.userId, req.user.username, req.query.limit)
      res.json({ ok: true, data })
    } catch (err) {
      console.error('读取审计失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 可选模型列表：前端下拉的唯一数据源。
  // 由服务端下发而不是前端硬编码，是为了"加/换模型只改 .env + models.js，前端零改动"；
  // 顺带让前端拿到 reasoning / vision 两个能力位，自己做"深度思考"开关与图片联动。
  app.get('/api/models', (req, res) => {
    try {
      // 租户白名单过滤：套餐只开放部分模型时，前端下拉直接看不到没开的选项——
      // 但白名单的强制校验在 /agui、/v1 入口（不信任前端），这里只是"少显示"。
      const allowed = tenantAllowedModels()
      const data = allowed.length ? listModels().filter(m => allowed.includes(m.id)) : listModels()
      // 全被过滤光（白名单配错，比如只写了已下线的模型名）时兜底回全量，
      // 否则租户用户连一个模型都选不了，问题会表现为"发消息报错"很难排查
      res.json({ ok: true, default: DEFAULT_MODEL, data: data.length ? data : listModels() })
    } catch (err) {
      console.error('读取模型列表失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // MCP 连接状态：运维/排查用。返回工具清单但不返回 command/args/headers——
  // 那些字段里常带 token，接口是给"任何登录用户"看的，不能顺带泄漏密钥
  app.get('/api/mcp', async (req, res) => {
    try {
      await initMcp()
      res.json({ ok: true, data: listMcpServers() })
    } catch (err) {
      console.error('读取 MCP 状态失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // 模型用量：只返回自己的。明细 + 汇总 + 配额进度一次给齐，前端用量页签直接渲染
  app.get('/api/usage', (req, res) => {
    try {
      res.json({
        ok: true,
        detail: listUsage(req.user.userId, req.query.limit),
        summary: sumUsage(req.user.userId),
        quota: quotaSummary(req.user.userId), // 今日已用/上限/剩余：前端画进度条用
        // 租户级配额（套餐层）：整租户共享的每日总额与当前用量。
        // limit=0 表示不限额（remaining 序列化成 null，JSON 里 Infinity 会变 null，
        // 这里显式归一让前端拿到确定语义：null = 不限）。
        tenantQuota: (() => {
          const t = checkTenantQuota()
          return { used: t.used, limit: t.limit, remaining: t.limit > 0 ? t.remaining : null }
        })()
      })
    } catch (err) {
      console.error('读取用量失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ===== 租户管理（多租户阶段 2a）=====
  // 三层闸门：requireAuth（已登录）→ requireAdmin（平台管理员）→ requireDefaultTenant（默认租户上下文）。
  // 再加 authType='session' 与现有 admin 接口一致：管理动作必须是浏览器里的人，API Key 不给权限。
  app.use('/api/admin/tenants', requireAuth, requireAdmin, requireDefaultTenant, (req, res, next) => {
    if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
    next()
  }, tenantAdminRouter)

  // 管理员路由（用户 / 配额 / 审计 / 全局用量），依赖显式注入。
  // 全部端点要求 authType === 'session'：admin 的 API key 泄露不能变成"改别人限额"的钥匙。
  registerAdminRoutes(app, { requireAuth, requireAdmin, db, setUserQuota, recordAudit })
}

module.exports = { registerMiscRoutes }
