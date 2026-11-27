/**
 * tenant-admin-routes.js —— 阶段 2a：租户管理接口
 *
 * 只有「默认库的 admin」能调用。挂载位置在 requireAuth + requireAdmin 之后，
 * 再加一层 requireDefaultTenant 闸门：带 acme 租户头 + acme 库 admin token 也不能
 * 注册/停用别家租户——那是平台运营权限，不是租户自己的权限。
 *
 * 接口：
 *   GET    /api/admin/tenants          列出租户
 *   POST   /api/admin/tenants          注册租户 { id, name }
 *   PATCH  /api/admin/tenants/:id/status  停用/启用 { status: active|disabled }
 *
 * 注意：注册租户只是往注册表加一行，库文件在首次带该租户头访问时由 db 路由代理
 * 自动创建（initializeSchema 建全套表 + 跑迁移）。这样注册接口不碰大 IO，
 * 也不会因为某个租户库中途创建失败而留下半注册状态。
 */
const { Router } = require('express')
const tenant = require('./tenant')

const router = Router()

/** 再加一道闸门：必须在默认租户上下文里。防止租户 admin 越权管理平台租户表。 */
function requireDefaultTenant(req, res, next) {
  if (req.tenantId && req.tenantId !== tenant.DEFAULT_TENANT) {
    return res.status(403).json({ error: '租户管理只能在默认租户下进行' })
  }
  next()
}

router.get('/', (req, res) => {
  res.json({ ok: true, data: tenant.listTenants() })
})

router.post('/', (req, res) => {
  try {
    const record = tenant.createTenant({
      id: req.body?.id,
      name: req.body?.name || '',
      status: 'active'
    })
    res.json({ ok: true, tenant: record })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

router.patch('/:id/status', (req, res) => {
  try {
    const record = tenant.setTenantStatus(req.params.id, req.body?.status)
    res.json({ ok: true, tenant: record })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

module.exports = { router, requireDefaultTenant }
