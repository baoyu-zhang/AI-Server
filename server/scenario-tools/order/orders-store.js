/**
 * orders-store.js —— 订单状态与最近一次风险评估结果的持久化（订单场景）
 *
 * ===== 这是「第三个场景」存在的意义 =====
 *
 * 前两个场景（招聘、合同）证明了「场景可插拔」不是纸上谈兵，
 * 但只有两个样本时，架构到底是不是真的解耦，还是只是恰好适配了这两个。
 *
 * 订单场景是刻意选的**压力测试样本**，因为它跟前两个有本质差异：
 *
 *   招聘   —— 文档是简历，评价对象是「人」
 *   合同   —— 文档是合同，评价对象是「条款」
 *   订单   —— 文档可能只是订单快照，真正的主体是**结构化数据**
 *               （金额、履约状态、下单时间、客户等级）
 *
 * 如果架构只支持「上传文档 → 按文档打分」这一种形态，
 * 订单场景会立刻露馅：结构化字段根本无处安放。
 *
 * 这个场景因此验证了插件契约里 onDocumentIngested 与 routes 的真正价值：
 * 订单的主数据存在结构化表里，文档只是附件。
 *
 * ===== 与前两个 store 的关系 =====
 *
 * 结构、并发策略（写串行化）、幂等语义、可见性规则与 contracts-store 完全一致，
 * 只是业务字段从 contractId/clauseId 换成 orderId/contractId。
 *
 * 唯一的新增是「金额」这类可计算字段的处理：
 * 金额一律以「分」为单位的整数存储与比较，绝不用浮点——
 * 0.1 + 0.2 !== 0.3 这种事在订单场景是不能接受的。
 *
 * 本模块不做 HTTP、不认识 express，可被脚本直接调用。
 */
const fs = require('node:fs')
const path = require('node:path')

const DATA_DIR = require('../../paths').PATHS.DATA_DIR
const STORE_FILE = process.env.ORDERS_STORE_FILE || path.join(DATA_DIR, 'orders.json')

/**
 * 订单状态枚举。
 *
 * 与招聘（待筛选 → 初筛通过 → 待面试）、合同（待审查 → 审查中 → 待法务复核）
 * 完全不同——这正是场景独立性的体现：状态机本身就是行业知识。
 *
 * 这里选的是电商/采购里最通用的一条主线：
 * 待风控 → 风控通过 / 风控拦截 → 待履约 → 履约中 → 已完成 / 已取消
 */
const ORDER_STATUS = [
  '待风控',
  '风控通过',
  '风控拦截',
  '待履约',
  '履约中',
  '已完成',
  '已取消'
]

/**
 * 风险等级枚举。与状态分开：状态是「订单走到哪一步」，风险等级是「这笔单有多可疑」。
 * 两个正交——一单可以同时是「待履约」且「低风险」。
 */
const RISK_LEVELS = ['低风险', '中风险', '高风险']

/** 内存缓存：null = 还没加载过（不能用 [] 代替，否则区分不了"空表"和"没读过"） */
let cache = null
/** 写操作队列：所有落盘串成一条 Promise 链，天然避免并发覆盖 */
let writeChain = Promise.resolve()

async function loadAll() {
  if (cache) return cache
  try {
    const raw = await fs.promises.readFile(STORE_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    cache = Array.isArray(parsed?.orders) ? parsed.orders : []
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[orders] 读取失败，按空表处理：', err.message)
    cache = []
  }
  return cache
}

/**
 * 落盘：临时文件 + rename 原子替换。
 * rename 在部分环境会被拦（只读挂载、Windows 文件占用、EPERM），
 * 必须退化成直接覆盖写——丢原子性只影响极端掉电，不退化的后果是状态全丢。
 */
function persist() {
  writeChain = writeChain
    .then(async () => {
      await fs.promises.mkdir(path.dirname(STORE_FILE), { recursive: true })
      const tmp = `${STORE_FILE}.tmp`
      const payload = JSON.stringify({ orders: cache }, null, 2)
      await fs.promises.writeFile(tmp, payload, 'utf8')
      try {
        await fs.promises.rename(tmp, STORE_FILE)
      } catch (err) {
        console.warn(`[orders] rename 失败（${err.code || err.message}），改为直接覆盖写`)
        await fs.promises.writeFile(STORE_FILE, payload, 'utf8')
        await fs.promises.rm(tmp, { force: true }).catch(() => {})
      }
    })
    .catch(err => {
      console.error('[orders] 写入失败：', err.message)
    })
  return writeChain
}

/**
 * 列表：按状态/风险等级筛选，按登录用户圈定可见范围。
 * 可见性规则与向量库一致：带 userId 的只归本人，无主的旧记录对所有人可见。
 * @param {{status?: string, riskLevel?: string, userId?: string}} [filter]
 * @returns {Promise<Array>}
 */
async function listOrders(filter = {}) {
  const all = await loadAll()
  const { status, riskLevel, userId } = filter || {}
  return all
    .filter(item => (!userId || !item.userId || item.userId === userId))
    .filter(item => (status ? item.status === status : true))
    .filter(item => (riskLevel ? item.riskLevel === riskLevel : true))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

/**
 * 按 orderId 查一条（带用户可见性约束）
 * @param {string} orderId
 * @param {string} [userId]
 * @returns {Promise<object|null>}
 */
async function getOrder(orderId, userId) {
  const all = await loadAll()
  return all.find(item =>
    item.orderId === orderId && (!userId || !item.userId || item.userId === userId)
  ) || null
}

/**
 * 新增或更新订单（入库时调用）。
 *
 * 为什么是 upsert：同一张订单可能先传初版、再传修订版，orderId 不变必须合并成一条，
 * 否则列表里会出现两张"同一张订单"。
 * 语义上还顺带保证了"状态不丢"——重新上传不会把已有的"履约中"重置回"待风控"。
 *
 * @param {object} params
 * @param {string} params.orderId
 * @param {number} [params.amountCents] 金额（分）
 * @param {string} [params.customerTier] 客户等级
 * @param {string} [params.name] 展示名
 * @param {string} [params.fileName] 最近一次上传的文件名
 * @param {string} [params.userId] 归属用户
 * @returns {Promise<object>}
 */
async function upsertOrder({ orderId, amountCents, customerTier, name, fileName, userId }) {
  const id = String(orderId || '').trim()
  if (!id) throw new Error('orderId 不能为空')
  const all = await loadAll()
  const existing = all.find(item =>
    item.orderId === id && (!userId || !item.userId || item.userId === userId)
  )
  const now = Date.now()

  if (existing) {
    if (name) existing.name = name
    if (fileName) existing.fileName = fileName
    // 金额：只在明确给了数字时才更新，0 元订单是合法值不能用真值判断
    if (Number.isFinite(amountCents)) existing.amountCents = Math.round(amountCents)
    if (customerTier) existing.customerTier = customerTier
    if (userId && !existing.userId) existing.userId = userId
    existing.updatedAt = now
    await persist()
    return existing
  }

  const record = {
    orderId: id,
    userId: userId || '',
    name: name || String(fileName || id).replace(/\.[^.]+$/, ''),
    fileName: fileName || '',
    // 金额一律存「分」的整数。undefined 表示还没填，不是 0 元
    amountCents: Number.isFinite(amountCents) ? Math.round(amountCents) : null,
    customerTier: customerTier || '',
    status: ORDER_STATUS[0], // 新入库一律「待风控」
    lastScore: null,
    lastVerdict: '',
    riskLevel: '',
    createdAt: now,
    updatedAt: now
  }
  all.push(record)
  await persist()
  return record
}

/**
 * 改状态。审批工具 resume 后真正执行的动作。
 * @param {string} orderId
 * @param {string} status
 * @param {string} [userId]
 * @returns {Promise<{ok: boolean, record?: object, error?: string, unchanged?: boolean, from?: string}>}
 */
async function updateOrderStatus(orderId, status, userId) {
  const id = String(orderId || '').trim()
  const next = String(status || '').trim()
  if (!id) return { ok: false, error: '缺少 orderId' }
  if (!ORDER_STATUS.includes(next)) {
    return { ok: false, error: `状态「${next}」不在允许范围内，只能是：${ORDER_STATUS.join(' / ')}` }
  }
  const all = await loadAll()
  const record = all.find(item =>
    item.orderId === id && (!userId || !item.userId || item.userId === userId)
  )
  if (!record) return { ok: false, error: `订单「${id}」不存在，请先上传该订单` }
  if (record.status === next) {
    return { ok: true, record, unchanged: true }
  }
  const from = record.status
  record.status = next
  record.updatedAt = Date.now()
  await persist()
  return { ok: true, record, from }
}

/**
 * 记录最近一次风险评估结果。
 * 只存结论不存明细：明细在当轮 tool-result 里。
 * @param {string} orderId
 * @param {{score: number, verdict: string, riskLevel: string}} result
 * @param {string} [userId]
 */
async function recordAssessment(orderId, { score, verdict, riskLevel } = {}, userId) {
  const id = String(orderId || '').trim()
  if (!id) return null
  const all = await loadAll()
  let record = all.find(item =>
    item.orderId === id && (!userId || !item.userId || item.userId === userId)
  )
  if (!record) {
    record = {
      orderId: id,
      userId: userId || '',
      name: id,
      fileName: '',
      amountCents: null,
      customerTier: '',
      status: ORDER_STATUS[0],
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    all.push(record)
  } else if (userId && !record.userId) {
    record.userId = userId
  }
  if (typeof score === 'number') record.lastScore = score
  if (verdict) record.lastVerdict = verdict
  if (riskLevel) record.riskLevel = riskLevel
  record.assessedAt = Date.now()
  record.updatedAt = Date.now()
  await persist()
  return record
}

module.exports = {
  ORDER_STATUS,
  RISK_LEVELS,
  listOrders,
  getOrder,
  upsertOrder,
  updateOrderStatus,
  recordAssessment
}
