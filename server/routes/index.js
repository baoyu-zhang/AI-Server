/**
 * server/routes/index.js —— 受保护路由的统一装配点
 *
 * 入口只需一件事：在 requireAuth 之后调用 registerProtectedRoutes(app, { 两个限流器 })。
 * 其余依赖由各路由模块在顶部自己 require 一次，不再从入口层层透传十几个句柄——
 * 原来入口直接 require 30 个模块，很大一部分只是为了给路由"递工具"。
 *
 * 挂载顺序沿用原入口：场景路由 → 账号自助 → AG-UI → 文档 → 凭证 → 兼容端点 → 管理接口。
 * 所有路径互不冲突，顺序变化不影响匹配；但 404 兜底与错误出口必须在最后，
 * 由 routes/error-handler.js 负责。
 */
const { registerAguiRoutes } = require('./agui')
const { registerDocumentRoutes } = require('./documents')
const { registerCompatRoutes } = require('./compat')
const { registerMiscRoutes } = require('./misc')
const { registerCredentialRoutes } = require('./credentials')
const { registerScenarioRoutes } = require('../agui-tools')
const { requireAuth } = require('../auth')
const { accountRouter } = require('../account-routes')
const { tenantAllowedModels } = require('../model-access')
const { requireAdmin } = require('../rbac')
const { recordAudit } = require('../audit')
const db = require('../db')
const { setUserQuota } = require('../quota')
const { createApiKey, listApiKeys, revokeApiKey } = require('../api-keys')
const { EVENTS: WEBHOOK_EVENTS, addWebhook, listWebhooks, deleteWebhook, listDeliveries } = require('../webhook-store')

function registerProtectedRoutes(app, deps) {
  const { aguiRateLimit, compatRateLimit } = deps

  // 场景插件的业务数据接口，和底座路由享受完全相同的鉴权保护
  registerScenarioRoutes(app)
  // 账号自助 / 记忆管理 / 会话删除 / 用户停用
  app.use('/api', accountRouter)

  registerAguiRoutes(app, { aguiRateLimit, tenantAllowedModels })
  registerDocumentRoutes(app)
  registerCredentialRoutes(app, {
    requireAuth, createApiKey, listApiKeys, revokeApiKey, recordAudit,
    WEBHOOK_EVENTS, addWebhook, listWebhooks, deleteWebhook, listDeliveries
  })
  registerCompatRoutes(app, { compatRateLimit, tenantAllowedModels, requireAuth })
  registerMiscRoutes(app, { requireAuth, requireAdmin, db, setUserQuota, recordAudit, tenantAllowedModels })
}

module.exports = { registerProtectedRoutes }
