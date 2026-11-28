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
const pricing = require('./pricing') // 模型单价表：把 token 折算成钱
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

/**
 * 月份区间 → 毫秒时间戳。
 *
 * 边界按**北京时间**切：北京时间的月初 00:00 对应 UTC 前一天 16:00。
 * 这里用固定 -8 小时偏移算，而不是 localtime——账单必须有一套明确的时区口径，
 * 不能随服务器在哪台机器上跑而变。
 *
 * @param {number} offset 相对当前月的偏移：0=本月，-1=上个月
 * @param {string} [monthStr] 指定月份 'YYYY-MM'（给了就忽略 offset）
 */
function monthRange(offset = 0, monthStr = null) {
  const now = new Date()
  let y = now.getUTCFullYear()
  let m = now.getUTCMonth() + 1
  if (monthStr) {
    y = Number(monthStr.slice(0, 4))
    m = Number(monthStr.slice(5, 7))
  } else {
    m += offset
    while (m < 1) { m += 12; y -= 1 }
    while (m > 12) { m -= 12; y += 1 }
  }
  const month = `${y}-${String(m).padStart(2, '0')}`
  const startMs = Date.UTC(y, m - 1, 1) - 8 * 3600 * 1000
  const endMs = Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - 8 * 3600 * 1000
  return { month, startMs, endMs }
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
 *
 * @param {object} instance 租户库连接
 * @param {number} sinceMs 统计起点
 * @param {{byok?:boolean}} opts byok=true 时只统计 token 不折算金额（客户用自己的 Key 付费，平台成本为 0）
 */
function queryTenantUsage(instance, sinceMs, opts = {}) {
  const totals = instance.prepare(`
    SELECT COALESCE(SUM(total_tokens), 0) AS tokens, COUNT(*) AS runs
    FROM model_usage WHERE created_at >= ?
  `).get(sinceMs)
  const today = instance.prepare(`
    SELECT COALESCE(SUM(total_tokens), 0) AS tokens
    FROM model_usage WHERE created_at >= ?
  `).get(startOfToday())
  // 按「模型 × 北京自然日 × 北京小时」分桶：单价分峰谷定价，笼统按天算价会有肉眼可见的偏差。
  // 时间戳存的是毫秒，SQLite 的 strftime 要秒，所以先除 1000；'+8 hours' 固定成北京时间，
  // 账单口径不随服务器所在机房变化。
  const buckets = instance.prepare(`
    SELECT model,
           strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', '+8 hours') AS day,
           strftime('%H', created_at / 1000, 'unixepoch', '+8 hours') AS hour,
           COUNT(*) AS runs,
           COALESCE(SUM(input_tokens), 0) AS inputTokens,
           COALESCE(SUM(output_tokens), 0) AS outputTokens,
           COALESCE(SUM(total_tokens), 0) AS tokens
    FROM model_usage WHERE created_at >= ?
    GROUP BY model, day, hour
  `).all(sinceMs)

  const priced = pricing.priceBuckets(buckets)
  // BYOK 租户：钱由客户自己的 DeepSeek 账号付，平台这边成本为 0
  const costCNY = opts.byok ? 0 : priced.costCNY
  const byModel = priced.byModel.map(m => (opts.byok ? { ...m, costCNY: 0 } : m))
  const byDay = priced.byDay.map(d => (opts.byok ? { ...d, costCNY: 0 } : d))
  const totalsIn = buckets.reduce((a, b) => a + b.inputTokens, 0)
  const totalsOut = buckets.reduce((a, b) => a + b.outputTokens, 0)

  return {
    tokens: totals.tokens,
    runs: totals.runs,
    todayTokens: today.tokens,
    inputTokens: totalsIn,
    outputTokens: totalsOut,
    costCNY,
    billingMode: opts.byok ? 'byok' : 'platform',
    byModel: byModel.map(r => ({
      model: r.model,
      runs: r.runs,
      tokens: r.tokens,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      costCNY: r.costCNY
    })),
    byDay: byDay.map(r => ({ day: r.day, runs: r.runs, tokens: r.tokens, costCNY: r.costCNY }))
  }
}

/** 全租户用量总览。某租户库打不开（已删/损坏）不阻塞整体，单独标记。 */
router.get('/usage', (req, res) => {
  const since = Date.now() - parseDays(req) * 86400000
  const rows = [{ id: tenant.DEFAULT_TENANT, name: '默认租户（平台自用）' }, ...tenant.listTenants()]
  const data = rows.map(t => {
    try {
      const instance = t.id === tenant.DEFAULT_TENANT ? db.getDefault() : db.getForTenant(t.id)
      const byok = Boolean(t.hasProviderKey)
      return {
        tenantId: t.id,
        name: t.name,
        status: t.status || 'active',
        billingMode: byok ? 'byok' : 'platform',
        ...queryTenantUsage(instance, since, { byok })
      }
    } catch (err) {
      return { tenantId: t.id, name: t.name, status: t.status || 'unknown', error: err.message, tokens: 0, runs: 0, todayTokens: 0, costCNY: 0, byModel: [], byDay: [] }
    }
  })
  res.json({ ok: true, days: parseDays(req), pricing: pricing.pricingMeta(), data })
})

/** 单租户明细：总览表格点"明细"后展示按模型/按天拆分。 */
router.get('/:id/usage', (req, res) => {
  try {
    const id = req.params.id
    const record = tenant.getTenant(id) || (id === tenant.DEFAULT_TENANT ? { id, name: '默认租户' } : null)
    if (!record) return res.status(404).json({ error: `租户不存在：${id}` })
    const instance = id === tenant.DEFAULT_TENANT ? db.getDefault() : db.getForTenant(id)
    const byok = Boolean(record.hasProviderKey)
    res.json({
      ok: true,
      days: parseDays(req),
      tenant: record,
      billingMode: byok ? 'byok' : 'platform',
      pricing: pricing.pricingMeta(),
      ...queryTenantUsage(instance, Date.now() - parseDays(req) * 86400000, { byok })
    })
  } catch (err) {
    res.status(400).json({ error: err.message })
  }
})

/**
 * ===== 月度账单 =====
 *
 * 为什么单开一个接口而不是让前端自己拼：账单是**要发给客户的正式凭据**，
 * 它必须由服务端一次性算出来——口径（哪个价、哪个时间段、含不含节假日）只有一处定义，
 * 前端拿到的就是最终结果，避免两边各算一遍对不上。
 *
 * 与「用量报表」的区别：报表是运营看的趋势（近 N 天），账单是结算用的凭证（自然月 + 金额 + 按人拆分）。
 */
router.get('/:id/bill', (req, res) => {
  try {
    const id = req.params.id
    const record = tenant.getTenant(id) || (id === tenant.DEFAULT_TENANT ? { id, name: '默认租户' } : null)
    if (!record) return res.status(404).json({ error: `租户不存在：${id}` })

    // month 参数形如 2026-11；缺省取上个月（账单通常在次月出）
    const month = /^\d{4}-\d{2}$/.test(req.query?.month || '')
      ? req.query.month
      : monthRange(-1).month
    const { startMs, endMs } = monthRange(0, month)

    const instance = id === tenant.DEFAULT_TENANT ? db.getDefault() : db.getForTenant(id)
    const byok = Boolean(record.hasProviderKey)

    // 按 (模型, 自然日, 小时) 分桶：峰谷定价要求精确到小时
    const buckets = instance.prepare(`
      SELECT model, user_id AS userId,
             strftime('%Y-%m-%d', created_at / 1000, 'unixepoch', '+8 hours') AS day,
             strftime('%H', created_at / 1000, 'unixepoch', '+8 hours') AS hour,
             COUNT(*) AS runs,
             COALESCE(SUM(input_tokens), 0) AS inputTokens,
             COALESCE(SUM(output_tokens), 0) AS outputTokens,
             COALESCE(SUM(total_tokens), 0) AS tokens
      FROM model_usage WHERE created_at >= ? AND created_at < ?
      GROUP BY model, user_id, day, hour
    `).all(startMs, endMs)

    const priced = pricing.priceBuckets(buckets)

    // 按人拆分：账单要能落到具体人头，否则"是谁用掉的"无法追溯
    const byUserMap = new Map()
    for (const b of buckets) {
      const at = Date.parse(`${b.day}T${String(b.hour).padStart(2, '0')}:00:00Z`) - 8 * 3600 * 1000
      const { cost } = pricing.computeCost({
        model: b.model,
        inputTokens: b.inputTokens,
        outputTokens: b.outputTokens,
        at
      })
      if (!byUserMap.has(b.userId)) {
        byUserMap.set(b.userId, { userId: b.userId, username: null, runs: 0, tokens: 0, inputTokens: 0, outputTokens: 0, costCNY: 0 })
      }
      const u = byUserMap.get(b.userId)
      u.runs += b.runs
      u.tokens += b.tokens
      u.inputTokens += b.inputTokens
      u.outputTokens += b.outputTokens
      u.costCNY += cost
    }
    // 用户名从租户库的 users 表取（查不到就留 null，不影响出账）
    const byUser = [...byUserMap.values()].map(u => {
      let username = null
      try {
        const row = instance.prepare('SELECT username FROM users WHERE id = ?').get(u.userId)
        username = row?.username || null
      } catch (err) {
        // 查不到用户名不该让整张账单失败（用户可能被删了），但要留下痕迹便于排查
        console.warn('[bill] 用户名查询失败', { userId: u.userId, error: err?.message })
      }
      return { ...u, username, costCNY: byok ? 0 : Math.round(u.costCNY * 100) / 100 }
    }).sort((a, b) => b.costCNY - a.costCNY)

    const totals = {
      runs: buckets.reduce((a, b) => a + b.runs, 0),
      tokens: buckets.reduce((a, b) => a + b.tokens, 0),
      inputTokens: buckets.reduce((a, b) => a + b.inputTokens, 0),
      outputTokens: buckets.reduce((a, b) => a + b.outputTokens, 0),
      costCNY: byok ? 0 : priced.costCNY
    }

    recordAudit({
      userId: req.user?.userId, actor: req.user?.username, action: 'admin.tenant_bill',
      target: id, ip: req.ip, detail: { month, costCNY: totals.costCNY }
    })

    res.json({
      ok: true,
      month,
      tenant: { id, name: record.name },
      billingMode: byok ? 'byok' : 'platform',
      // BYOK 租户：钱由客户自己的账号付给 DeepSeek，平台侧不产生成本，账单只列用量
      billingNote: byok
        ? '该租户使用自带 Key，费用由客户直接支付给模型厂商，平台侧成本为 0'
        : '按 DeepSeek 官方单价折算（输入按缓存未命中价估算）',
      pricing: pricing.pricingMeta(),
      totals,
      byDay: priced.byDay.map(d => ({ ...d, costCNY: byok ? 0 : d.costCNY })),
      byModel: priced.byModel.map(m => ({ ...m, costCNY: byok ? 0 : m.costCNY })),
      byUser
    })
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
