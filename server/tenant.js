/**
 * tenant.js —— 租户注册表与租户上下文（阶段 1：只建地基，不改变请求行为）
 *
 * ===== 这个阶段做什么 / 不做什么 =====
 * 做：
 *   ① 维护一份租户注册表（哪个租户、状态、对应的库文件路径）；
 *   ② 从 AsyncLocalStorage 读「当前租户」；没有就是默认租户。
 * 不做：
 *   - 不改任何现有请求的行为。现在所有请求都没有 tenantId，读到的都是默认租户，
 *     默认租户的库就是原来的 data/app.db——和改造前逐字节一致。
 *   - 不解析 Host / header / API Key 来切换租户。那是阶段 2 的事，
 *     必须等隔离性测试通过之后才接，否则一旦解析错了就是数据串号。
 *
 * ===== 为什么注册表用独立 JSON 而不是放进 SQLite =====
 * 租户注册表要回答的第一个问题是「这个租户的库在哪」。如果注册表本身放在某个
 * SQLite 库里，就变成鸡生蛋：要读注册表先得知道开哪个库。放独立 JSON（很小的文件，
 * 几十个租户才几 KB）就没有这个循环依赖，而且运维时可以直接 cat 看有哪些租户。
 * 写用「临时文件 + rename」原子替换，避免进程崩在写一半留下坏 JSON。
 *
 * ===== 默认租户的设计（保证零回归的关键）=====
 * DEFAULT_TENANT 是内置的，不写进注册表文件。任何读不到租户上下文的场景
 * （启动期、定时任务、工具内部、没接租户的旧请求）都落到它，库文件就是原来的
 * PATHS.DB_FILE。这样「阶段 1 上线后，老功能全部照常工作」是结构保证的，
 * 不是靠测试碰运气。
 */
const path = require('node:path')
const fs = require('node:fs')
const crypto = require('node:crypto')
const { PATHS } = require('./paths')

const DEFAULT_TENANT = 'default'

// 注册表放在数据根目录下；测试脚本可用 APP_DATA_DIR 指到 /tmp，不碰正式数据。
const REGISTRY_FILE = path.join(PATHS.DATA_DIR, 'tenants.json')
const TENANT_DB_ROOT = path.join(PATHS.DATA_DIR, 'tenants')

/** 租户 id 白名单：只允许小写字母/数字/中划线，长度 2-48。挡住路径穿越和 SQL 注入。 */
const TENANT_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/

// ===== 邀请码：防「首个注册者自动当 admin」被抢注 =====
// first-user-wins 解决了「租户 admin 从哪来」，但谁先注册谁是老板这件事在公网很危险。
// 给租户配一个邀请码，只有拿到码的人才能完成首次（及后续）注册。
// 存 scrypt 哈希而不是明文：tenants.json 可能被运维 cat、被备份下载，不能裸放密码。
const INVITE_KEYLEN = 32
const INVITE_MIN_LEN = 8
const INVITE_MAX_LEN = 128

function hashInvite(code) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(String(code), salt, INVITE_KEYLEN).toString('hex')
  return `scrypt$${salt}$${hash}`
}

function verifyInvite(code, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return false
  if (typeof code !== 'string') return false
  const [, salt, hex] = stored.split('$')
  if (!salt || !hex) return false
  const expected = Buffer.from(hex, 'hex')
  const actual = crypto.scryptSync(code, salt, expected.length)
  // 长度不等时 timingSafeEqual 会抛错，自己挡掉；用恒定时间比较避免逐位猜码
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual)
}

/** 对外可见的租户记录：绝不把 inviteHash 泄漏给列表/管理接口，只给 hasInvite 标志。 */
function publicTenant(record) {
  if (!record) return null
  const { inviteHash, ...rest } = record
  return { ...rest, hasInvite: Boolean(inviteHash) }
}

function assertInviteCode(code) {
  const value = String(code ?? '').trim()
  if (value && (value.length < INVITE_MIN_LEN || value.length > INVITE_MAX_LEN)) {
    throw new Error(`邀请码长度需为 ${INVITE_MIN_LEN}~${INVITE_MAX_LEN} 位`)
  }
  return value
}

function readRegistry() {
  try {
    const raw = fs.readFileSync(REGISTRY_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    if (!parsed || !Array.isArray(parsed.tenants)) throw new Error('tenants 字段不是数组')
    return parsed
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, tenants: [] }
    // 注册表损坏时不能猜一个空表继续跑——那会让所有租户「看起来没注册」而落到默认库，
    // 是静默的数据串号。宁可启动失败让运维修文件。
    throw new Error(`租户注册表损坏（${REGISTRY_FILE}）：${err.message}`)
  }
}

function writeRegistry(data) {
  fs.mkdirSync(path.dirname(REGISTRY_FILE), { recursive: true })
  const tmp = `${REGISTRY_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, REGISTRY_FILE) // 原子替换：要么旧文件，要么新文件，没有半成品
}

/** 校验租户 id；返回规范化后的 id，非法直接抛错 */
function assertTenantId(id) {
  if (typeof id !== 'string' || !TENANT_ID_RE.test(id)) {
    throw new Error(`非法租户 id：${String(id)}（只允许 2-48 位小写字母/数字/中划线）`)
  }
  if (id === DEFAULT_TENANT) throw new Error('default 是内置租户，不能注册')
  return id
}

/** 租户库文件路径：默认租户用原库，其他租户一个文件一个库 */
function tenantDbFile(id) {
  if (!id || id === DEFAULT_TENANT) return PATHS.DB_FILE
  return path.join(TENANT_DB_ROOT, assertTenantId(id), 'app.db')
}

/** 取当前租户 id。没有上下文 / 上下文没设 → 默认租户（保证老行为不变） */
function getTenantId() {
  try {
    return require('./runtime').getContext().tenantId || DEFAULT_TENANT
  } catch {
    return DEFAULT_TENANT
  }
}

/** 列出租户（只读快照，调用方不要改返回值；inviteHash 已被脱敏） */
function listTenants() {
  return readRegistry().tenants.map(publicTenant)
}

/** 取单个租户（脱敏版；校验邀请码请用 verifyTenantInvite） */
function getTenant(id) {
  return publicTenant(readRegistry().tenants.find(t => t.id === id) || null)
}

/** 注册租户。幂等：已存在就返回原记录，不报错。inviteCode 非空则开启邀请码门槛。 */
function createTenant({ id, name = '', status = 'active', inviteCode = '' } = {}) {
  assertTenantId(id)
  if (!['active', 'disabled'].includes(status)) throw new Error('status 只能是 active 或 disabled')
  const code = assertInviteCode(inviteCode)
  const data = readRegistry()
  const existing = data.tenants.find(t => t.id === id)
  if (existing) return publicTenant(existing)
  const record = { id, name: String(name), status, createdAt: Date.now() }
  if (code) record.inviteHash = hashInvite(code)
  data.tenants.push(record)
  writeRegistry(data)
  return publicTenant(record)
}

/** 设置 / 轮换 / 清除邀请码。传空字符串或 null 表示清除（恢复开放注册）。 */
function setTenantInvite(id, inviteCode) {
  assertTenantId(id)
  const code = assertInviteCode(inviteCode)
  const data = readRegistry()
  const record = data.tenants.find(t => t.id === id)
  if (!record) throw new Error(`租户不存在：${id}`)
  if (code) record.inviteHash = hashInvite(code)
  else delete record.inviteHash
  writeRegistry(data)
  return publicTenant(record)
}

/**
 * 注册前校验邀请码。
 * 返回 { required, ok }：required=false 表示这个租户没设码，保持原来的开放注册行为。
 * 注意这里直接读原始注册表，不能用 getTenant()——那个返回值已经把 inviteHash 脱敏了。
 */
function verifyTenantInvite(id, code) {
  if (!id || id === DEFAULT_TENANT) return { required: false, ok: true }
  const raw = readRegistry().tenants.find(t => t.id === id)
  if (!raw || !raw.inviteHash) return { required: false, ok: true }
  return { required: true, ok: verifyInvite(code, raw.inviteHash) }
}

/** 停用 / 启用租户。停用后新请求会被挡在门外（阶段 2 接路由时生效） */
function setTenantStatus(id, status) {
  assertTenantId(id)
  if (!['active', 'disabled'].includes(status)) throw new Error('status 只能是 active 或 disabled')
  const data = readRegistry()
  const record = data.tenants.find(t => t.id === id)
  if (!record) throw new Error(`租户不存在：${id}`)
  record.status = status
  writeRegistry(data)
  return publicTenant(record)
}

/**
 * 设置租户限额。limits.dailyTokens = 租户级每日 Token 总配额（套餐上限），
 * null/undefined 清除该项限制（恢复不限）。限额存在注册表而非租户库：
 * 检查发生在进租户库之前，且平台 admin 要在默认库就能改。
 */
function setTenantLimits(id, limits = {}) {
  assertTenantId(id)
  const data = readRegistry()
  const record = data.tenants.find(t => t.id === id)
  if (!record) throw new Error(`租户不存在：${id}`)
  record.limits = record.limits || {}
  if ('dailyTokens' in limits) {
    if (limits.dailyTokens === null || limits.dailyTokens === undefined || limits.dailyTokens === '') {
      delete record.limits.dailyTokens
    } else {
      const n = Number(limits.dailyTokens)
      if (!Number.isFinite(n) || n < 0) throw new Error('dailyTokens 必须是非负数字（0 = 不限制）')
      if (n === 0) delete record.limits.dailyTokens
      else record.limits.dailyTokens = Math.floor(n)
    }
  }
  if (!Object.keys(record.limits).length) delete record.limits
  writeRegistry(data)
  return publicTenant(record)
}

/** 读租户级每日 Token 限额。无记录/未设置 → 0（不限制）。 */
function getTenantDailyTokenLimit(id) {
  if (!id || id === DEFAULT_TENANT) return 0
  const raw = readRegistry().tenants.find(t => t.id === id)
  const v = raw?.limits?.dailyTokens
  return v == null ? 0 : Math.max(0, Math.floor(Number(v)))
}

/**
 * 在一个指定租户的上下文里跑一段异步逻辑。
 * 阶段 1 主要给测试脚本和运维脚本用——业务请求暂时还不会带 tenantId，
 * 所以这是目前唯一能验证「两个租户数据互不可见」的入口。
 */
async function runWithTenant(id, fn) {
  if (id && id !== DEFAULT_TENANT) {
    const t = getTenant(id)
    if (!t) throw new Error(`租户不存在：${id}`)
    if (t.status !== 'active') throw new Error(`租户已停用：${id}`)
    assertTenantId(id)
  }
  const runtime = require('./runtime')
  // 用 runWithContext 新开作用域而不是 setContext：
  // 测试脚本/后台任务一开始不在 ALS 作用域里，setContext 会静默失效（store 是 undefined），
  // 那样 db 路由读不到 tenantId，所有写入都会落到默认库——隔离测试就变成了假通过。
  // runWithContext 的作用域覆盖 fn 里所有 await / then，函数返回自动恢复上一个租户。
  return runtime.runWithContext({ tenantId: id || DEFAULT_TENANT }, fn)
}

module.exports = {
  DEFAULT_TENANT,
  REGISTRY_FILE,
  TENANT_DB_ROOT,
  TENANT_ID_RE,
  getTenantId,
  tenantDbFile,
  listTenants,
  getTenant,
  createTenant,
  setTenantStatus,
  setTenantInvite,
  setTenantLimits,
  getTenantDailyTokenLimit,
  verifyTenantInvite,
  runWithTenant
}
