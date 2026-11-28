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
 *   PATCH  /api/admin/tenants/:id/invite  轮换/清除邀请码
 *   PATCH  /api/admin/tenants/:id/limits  租户级每日 token 限额
 *   GET    /api/admin/tenants/usage?days=7   全租户用量总览（平台报表）
 *   GET    /api/admin/tenants/:id/usage      单租户用量明细（按模型拆分）
 *   GET    /api/admin/tenants/:id/export     导出租户库快照（SQLite 一致性快照）
 *   PATCH  /api/admin/tenants/:id/models     模型白名单 { allowedModels: [] }
 *   PATCH  /api/admin/tenants/:id/provider-key  自带 LLM Key { apiKey }
 *   DELETE /api/admin/tenants/:id            删除租户（body.confirm 必须等于租户 id）
 *
 * 注意：注册租户只是往注册表加一行，库文件在首次带该租户头访问时由 db 路由代理
 * 自动创建（initializeSchema 建全套表 + 跑迁移）。这样注册接口不碰大 IO，
 * 也不会因为某个租户库中途创建失败而留下半注册状态。
 */
const { Router } = require('express')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const tenant = require('./tenant')
const db = require('./db')
const models = require('./models')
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

// ===== 用量报表：平台运营看"每家客户用了多少" =====
// 分库后用量天然按租户分表（model_usage 在各租户库内），聚合报表就是在平台侧
// 逐个租户库跑 SUM。为什么不做"全局台账表"：那等于把记账再抄一遍，两份数据必然
// 漂移；直接读各库源头，账永远对得上。代价是要开 N 个库连接——getForTenant 有
// 连接缓存，报表轮询开销可控。

/** 解析 days 参数：1~90，默认 7。报表窗口太长没有运营意义，太短噪音大。 */
function parseDays(req) {
  const n = Number(req.query?.days)
  return Number.isFinite(n) && n >= 1 ? Math.min(Math.floor(n), 90) : 7
}

function startOfToday() {
  const d = new Date()
  d.setHours(0, 0, 0, 0)
  return d.getTime()
}

/**
 * 查一个租户库的用量汇总。传 DatabaseSync 实例而不是租户 id：
 * 停用租户的库 getForTenant 会拒绝打开，但报表恰恰最需要看停用前的历史账——
 * 所以由调用方决定怎么拿到连接（停用租户直接按文件路径开只读场景留待将来）。
 */
function queryTenantUsage(instance, sinceMs) {
  const totals = instance.prepare(`
    SELECT COALESCE(SUM(total_tokens), 0) AS tokens, COUNT(*) AS runs
    FROM model_usage WHERE created_at >= ?
  `).get(sinceMs)
  const today = instance.prepare(`
    SELECT COALESCE(SUM(total_tokens), 0) AS tokens
    FROM model_usage WHERE created_at >= ?
  `).get(startOfToday())
  const byModel = instance.prepare(`
    SELECT model, COUNT(*) AS runs, COALESCE(SUM(total_tokens), 0) AS tokens
    FROM model_usage WHERE created_at >= ? GROUP BY model ORDER BY tokens DESC
  `).all(sinceMs)
  const byDay = instance.prepare(`
    SELECT date(created_at / 1000, 'unixepoch', 'localtime') AS day,
           COALESCE(SUM(total_tokens), 0) AS tokens, COUNT(*) AS runs
    FROM model_usage WHERE created_at >= ?
    GROUP BY day ORDER BY day
  `).all(sinceMs)
  return {
    tokens: totals.tokens,
    runs: totals.runs,
    todayTokens: today.tokens,
    byModel: byModel.map(r => ({ model: r.model, runs: r.runs, tokens: r.tokens })),
    byDay: byDay.map(r => ({ day: r.day, tokens: r.tokens, runs: r.runs }))
  }
}

/** 全租户用量总览。某租户库打不开（已删/损坏）不阻塞整体，单独标记。 */
router.get('/usage', (req, res) => {
  const since = Date.now() - parseDays(req) * 86400000
  const rows = [{ id: tenant.DEFAULT_TENANT, name: '默认租户（平台自用）' }, ...tenant.listTenants()]
  const data = rows.map(t => {
    try {
      const instance = t.id === tenant.DEFAULT_TENANT ? db.getDefault() : db.getForTenant(t.id)
      return { tenantId: t.id, name: t.name, status: t.status || 'active', ...queryTenantUsage(instance, since) }
    } catch (err) {
      return { tenantId: t.id, name: t.name, status: t.status || 'unknown', error: err.message, tokens: 0, runs: 0, todayTokens: 0, byModel: [], byDay: [] }
    }
  })
  res.json({ ok: true, days: parseDays(req), data })
})

/** 单租户明细：总览表格点"明细"后展示按模型/按天拆分。 */
router.get('/:id/usage', (req, res) => {
  try {
    const id = req.params.id
    const record = tenant.getTenant(id) || (id === tenant.DEFAULT_TENANT ? { id, name: '默认租户' } : null)
    if (!record) return res.status(404).json({ error: `租户不存在：${id}` })
    const instance = id === tenant.DEFAULT_TENANT ? db.getDefault() : db.getForTenant(id)
    res.json({ ok: true, days: parseDays(req), tenant: record, ...queryTenantUsage(instance, Date.now() - parseDays(req) * 86400000) })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// ===== 导出租户库快照 =====
// 为什么用 VACUUM INTO 而不是直接拷文件：业务在跑时库文件带着 WAL，裸拷出来
// 可能缺最近几笔事务甚至打不开。VACUUM INTO 在源库的一个读事务里生成完整、
// 自洽的单文件快照，官方推荐的一致性备份方式。导出到系统临时目录、流完即删。
router.get('/:id/export', (req, res) => {
  const id = req.params.id
  try {
    const record = tenant.getTenant(id) || (id === tenant.DEFAULT_TENANT ? { id, name: '默认租户' } : null)
    if (!record) return res.status(404).json({ error: `租户不存在：${id}` })
    const instance = id === tenant.DEFAULT_TENANT ? db.getDefault() : db.getForTenant(id)
    const tmp = path.join(os.tmpdir(), `tenant-${id}-${Date.now()}.db`)
    instance.exec(`VACUUM INTO '${tmp.replace(/'/g, "''")}'`)
    recordAudit({ userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_export', target: id, ip: req.ip })
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename="tenant-${id}-${new Date().toISOString().slice(0, 10)}.db"`)
    const stream = fs.createReadStream(tmp)
    stream.on('close', () => { try { fs.unlinkSync(tmp) } catch { /* 清理失败无害 */ } })
    stream.pipe(res)
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// ===== 模型白名单（套餐）=====
router.patch('/:id/models', (req, res) => {
  try {
    const known = new Set(models.listModels().map(m => m.id))
    const list = Array.isArray(req.body?.allowedModels)
      ? req.body.allowedModels.map(m => String(m).trim()).filter(Boolean)
      : []
    const unknown = list.filter(m => !known.has(m))
    if (unknown.length) {
      return res.status(400).json({ error: `未知模型：${unknown.join(', ')}`, available: [...known] })
    }
    const record = tenant.setTenantAllowedModels(req.params.id, list)
    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_models_update',
      target: req.params.id, ip: req.ip, detail: { allowedModels: record.allowedModels || [] }
    })
    res.json({ ok: true, tenant: record })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// ===== 自带 LLM Key（BYOK）：Key 加密落注册表，响应只回 hasKey 不回明文 =====
router.patch('/:id/provider-key', (req, res) => {
  try {
    const record = tenant.setTenantProviderKey(req.params.id, req.body?.apiKey ?? '')
    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_provider_key',
      target: req.params.id, ip: req.ip, detail: { enabled: record.hasProviderKey }
    })
    res.json({ ok: true, tenant: record, hasKey: record.hasProviderKey })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

// ===== 删除租户：软清理 + 可追溯 =====
// 三道保险：
//   ① body.confirm 必须逐字等于租户 id——防手滑点到就删了整家客户的数据；
//   ② 先关库连接再动文件，防止进程内残留句柄把已删路径重新写出来；
//   ③ 不真删，目录改名 .deleted-<时间戳> 留在原处——客户误删/反悔的挽回窗口，
//      彻底清理由运维定期处理这些目录（和备份保留策略一起管）。
router.delete('/:id', (req, res) => {
  const id = req.params.id
  if (req.body?.confirm !== id) {
    return res.status(400).json({ error: `删除是高危操作：请在请求体里传 {"confirm":"${id}"} 逐字确认` })
  }
  try {
    if (id === tenant.DEFAULT_TENANT) return res.status(400).json({ error: '默认租户不能删除' })
    const record = tenant.getTenant(id)
    if (!record) return res.status(404).json({ error: `租户不存在：${id}` })
    db.closeForTenant(id)
    const dir = path.join(tenant.TENANT_DB_ROOT, id)
    let archived = null
    if (fs.existsSync(dir)) {
      archived = `${dir}.deleted-${new Date().toISOString().replace(/[:.]/g, '-')}`
      fs.renameSync(dir, archived) // 同盘 rename 是原子的，不存在"删一半"
    }
    tenant.deleteTenant(id)
    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_delete',
      target: id, ip: req.ip, detail: { archived: archived || 'no-db-file' }
    })
    res.json({ ok: true, deleted: id, archived: archived || null })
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
