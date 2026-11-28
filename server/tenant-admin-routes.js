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
const crypto = require('node:crypto')
const tenant = require('./tenant')
const { recordAudit } = require('./audit')

const router = Router()

/** 新租户没指定邀请码时生成一个随机的（base64url 12 位，够用且好复制）。 */
function newInviteCode() {
  return crypto.randomBytes(9).toString('base64url')
}
// 生产建议设 TENANT_INVITE_REQUIRED=1：创建租户时自动发码，杜绝「注册了但没设码」。
// 默认关闭是为了零回归——现有脚本/客户调 POST /api/admin/tenants 不带 inviteCode 时
// 仍是开放注册，行为与改造前逐字节一致。
const INVITE_REQUIRED_BY_DEFAULT = process.env.TENANT_INVITE_REQUIRED === '1'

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
    const id = req.body?.id
    const existed = Boolean(tenant.getTenant(id))
    // 邀请码只在创建响应里明文出现一次；注册表里存的是 scrypt 哈希。
    // 是否自动发码由 TENANT_INVITE_REQUIRED 决定，默认关闭以保住现有行为。
    const inviteCode = String(req.body?.inviteCode || '').trim()
      || (INVITE_REQUIRED_BY_DEFAULT ? newInviteCode() : '')
    const record = tenant.createTenant({
      id,
      name: req.body?.name || '',
      status: 'active',
      inviteCode
    })
    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_create',
      target: id, ip: req.ip, detail: { inviteRequired: record.hasInvite, existed }
    })
    res.json({
      ok: true,
      tenant: record,
      // 已存在的租户不会改写邀请码，这里不能返回一个「看起来能用其实没存」的码
      inviteCode: existed || !inviteCode ? null : inviteCode,
      note: existed ? '租户已存在，邀请码未变更；如需重置请调用 PATCH /:id/invite' : undefined
    })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

/** 轮换 / 清除租户邀请码。传空 inviteCode 表示清除，恢复开放注册。 */
router.patch('/:id/invite', (req, res) => {
  try {
    const record = tenant.setTenantInvite(req.params.id, req.body?.inviteCode ?? '')
    const inviteCode = String(req.body?.inviteCode || '').trim() || null
    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_invite_update',
      target: req.params.id, ip: req.ip, detail: { enabled: record.hasInvite }
    })
    res.json({ ok: true, tenant: record, inviteCode })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

/** 设置租户限额（套餐）。目前支持 { dailyTokens: number }，传 0/null 表示不限制。 */
router.patch('/:id/limits', (req, res) => {
  try {
    const record = tenant.setTenantLimits(req.params.id, { dailyTokens: req.body?.dailyTokens })
    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_limits_update',
      target: req.params.id, ip: req.ip, detail: { dailyTokens: record.limits?.dailyTokens ?? null }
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
