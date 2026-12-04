/**
 * auth.js —— 注册 / 登录 / 会话校验
 *
 * ===== 为什么是"库里的 opaque token"而不是 JWT =====
 * JWT 是无状态的，一旦签发，就无法撤销，需要额外维护一个黑名单。好处是不查库。
 * express-session 虽然存数据库，实际上还是存内存中的，重启就没有了。
 * 内部工具的正确取舍是反过来的：每次请求查一次 SQLite（微秒级），换"登出立即生效"。
 * 也不用引入 jsonwebtoken 依赖，签发就是 crypto.randomBytes 一行。
 *
 * ===== 密码为什么用 scrypt =====
 * Node 内置，专为密码设计（内存难拟合，抗 GPU 暴力破解）；bcrypt/argon2 都要装原生依赖。
 * 存储格式 `scrypt$<salt>$<hash>`：将来升级参数（加大 N）时还能识别旧格式做迁移。
 * 比对必须用 timingSafeEqual——逐字节提前返回的 === 会被计时攻击逐位猜出来。
 */
const crypto = require('node:crypto')
const express = require('express')
const db = require('./db')
const tenant = require('./tenant')
const { log } = require('./logger')
const { recordAudit } = require('./audit')

const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000 // 30 天
const SCRYPT_KEYLEN = 64

// ============ 限流参数（环境变量可覆盖，测试脚本要能调小） ============
const LOGIN_MAX_FAILS = Number(process.env.LOGIN_MAX_FAILS || 5) // 同 IP+用户名连续失败几次锁
const LOGIN_LOCK_MS = Number(process.env.LOGIN_LOCK_MS || 15 * 60 * 1000) // 锁多久
const LOGIN_WINDOW_MS = Number(process.env.LOGIN_WINDOW_MS || 15 * 60 * 1000) // 失败计数多久自动清零（防止偶发错密码永久累积）
const REGISTER_MAX_PER_HOUR = Number(process.env.REGISTER_MAX_PER_HOUR || 60) // 同 IP 每小时注册上限（对外部署建议调成 5~10）

// 邀请码爆破保护：同 IP + 租户连续猜错 10 次 / 10 分钟内拒绝。
// 不持久化：重启即清零，避免把「手滑输错几次」变成长期封禁。
const INVITE_MAX_FAILS = Number(process.env.INVITE_MAX_FAILS || 10)
const INVITE_WINDOW_MS = Number(process.env.INVITE_WINDOW_MS || 10 * 60 * 1000)
const inviteFails = new Map()
function inviteFailKey(req) {
  return `${req.ip || 'unknown'}|${req.tenantId || 'default'}`
}
function inviteAttempts(req) {
  const key = inviteFailKey(req)
  const now = Date.now()
  const recent = (inviteFails.get(key) || []).filter(t => now - t < INVITE_WINDOW_MS)
  if (recent.length) inviteFails.set(key, recent)
  else inviteFails.delete(key)
  return recent
}
function inviteBlocked(req) {
  return inviteAttempts(req).length >= INVITE_MAX_FAILS
}
function noteInviteFail(req) {
  const key = inviteFailKey(req)
  const list = inviteFails.get(key) || []
  list.push(Date.now())
  inviteFails.set(key, list)
}
function clearInviteFails(req) {
  inviteFails.delete(inviteFailKey(req))
}

/**
 * 生成密码哈希。
 * 每次都用新的随机 salt，同样密码得到不同哈希；输出格式 `scrypt$<salt>$<hash>`，
 * 把参数和 salt 一起存进库里，校验时才能复现同一计算。
 *
 * @param {string} password 明文密码
 * @returns {string} 可直接入库的哈希串
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex')
  const hash = crypto.scryptSync(password, salt, SCRYPT_KEYLEN).toString('hex')
  return `scrypt$${salt}$${hash}`
}

/**
 * 校验明文密码与库中哈希是否匹配。
 * 脏数据/旧格式一律返回 false 而不是抛异常；比对走 timingSafeEqual 防计时攻击。
 *
 * @param {string} password 用户本次输入的明文密码
 * @param {string} stored 库里的 `scrypt$<salt>$<hash>` 串
 * @returns {boolean} 是否匹配
 */
function verifyPassword(password, stored) {
  //String(stored || '').为了避免是null和undefined，导致split方法报错，所以要先转换成字符串
  const [scheme, salt, hash] = String(stored || '').split('$')
  if (scheme !== 'scrypt' || !salt || !hash) return false
  const candidate = crypto.scryptSync(password, salt, SCRYPT_KEYLEN) // 1. 算出来的结果是 Buffer（二进制），假设长度为 64 字节
  const expected = Buffer.from(hash, 'hex') // 2. 从库里取出的 hash 是字符串，通过 Buffer.from 还原成了 Buffer（二进制），长度也是 64 字节
  // 长度不一致时 timingSafeEqual 会抛异常，先判长度再比
  //timingSafeEqual对比的必须是两个Buffer且长度必须完全一致，不能是字符串
  return candidate.length === expected.length && crypto.timingSafeEqual(candidate, expected)
}

/** 创建登录会话，返回给客户端的 token */
function createSession(userId) {
  const token = crypto.randomBytes(32).toString('hex')
  const now = Date.now()
  db.prepare('INSERT INTO sessions (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(token, userId, now, now + TOKEN_TTL_MS)
  return token
}

/** 登出：删掉会话行，token 立即失效 */
function revokeSession(token) {
  db.prepare('DELETE FROM sessions WHERE token = ?').run(token)
}

/**
 * 账号被停用时的统一收口：撤销本次出示的凭证 → 写审计 → 返回中文 403。
 *
 * 为什么单独抽一个函数：requireAuth 有 session / API Key 两条分支，两处都要
 * 「停用即拒绝」，逻辑收敛到一份才不会只挡住浏览器那条路；而"撤销凭证"两种
 * 凭证做法不同，集中在这里按 authType 分流最清楚。
 *
 * 撤销的是「本次请求出示的那一个凭证」，不是全量清空：
 *   - session：删 sessions 表里这一行（revokeSession），该 token 立即失效；
 *   - api-key：key 不进 sessions 表，按明文 SHA256 哈希把 api_keys 软吊销
 *     （哈希口径与 api-keys.js 的 sha256 完全一致，不引入新依赖）。
 * 真正的兜底是 requireAuth 每次都读 disabled——只要账号还停着，任何凭证
 * 都过不了这道闸门；撤销只是让"被拒的那把凭证"当场作废、不留活口。
 *
 * @param {object} req Express 请求（取 req.ip 写审计）
 * @param {object} res Express 响应（用于返回 403）
 * @param {object} ctx 本次被拒凭证的上下文，解构出以下四个字段
 * @param {string} ctx.token 本次请求出示的 Bearer 凭证明文
 * @param {'session'|'api-key'} ctx.authType 凭证类型，决定用哪种方式撤销
 * @param {string} ctx.userId 被停用用户的 id（写审计）
 * @param {string} ctx.username 被停用用户的用户名（写审计 actor）
 */
function denyDisabled(req, res, { token, authType, userId, username }) {
  if (authType === 'api-key') {
    // sk- 凭证不在 sessions 表，单独按 key_hash 精确吊销（ revoked_at IS NULL 防重复刷时间 ）
    const keyHash = crypto.createHash('sha256').update(token).digest('hex')
    db.prepare('UPDATE api_keys SET revoked_at = ? WHERE key_hash = ? AND revoked_at IS NULL')
      .run(Date.now(), keyHash)
  } else {
    revokeSession(token)
  }
  recordAudit({
    userId,
    actor: username,
    action: 'auth.disabled_denied',
    target: username,
    detail: { authType },
    ip: req.ip
  })
  return res.status(403).json({ error: '账号已被停用' })
}

/**
 * 把已确定的身份发布到异步上下文（AsyncLocalStorage）。
 *
 * ===== 为什么需要这一步 =====
 * 鉴权只解决"HTTP 这一层"知道是谁。但业务代码里"当前是谁"的需求出现在
 * 调用链深处：remember 工具 → 记忆判定 → 向量检索 → 写入 user_memory。
 * 这些函数不该、也不必层层接收 userId 参数——漏传一次就是数据越权
 * （A 用户读到 B 用户的记忆），而且不报错，是最难查的一类 bug。
 *
 * AsyncLocalStorage 让身份跟着异步调用链自动传递：
 *   await / setTimeout / Promise.then 之后，getUserId() 仍然读得到。
 *
 * ===== 为什么不是每次 setContext 都新开一个 ALS 作用域 =====
 * 已经在飞的异步任务（定时器、已发出的模型流）仍持有旧 store 引用，
 * 新 run() 会让它们看到"旧身份"，产生竞态。所以这里改成**修改同一个 store 对象**：
 * 共享引用 → 所有后续异步调用立即看到新值。
 *
 * @param {{userId:string, username:string, role:string, authType:string}} user
 */
function publishIdentity(user) {
  if (!user || !user.userId) return
  try {
    require('./runtime').setContext({
      userId: user.userId,
      username: user.username,
      role: user.role,
      authType: user.authType
    })
  } catch (err) {
    // 上下文发布失败不该影响鉴权结果：req.user 已经挂好了，业务照常走
    console.warn('[auth] 发布身份到异步上下文失败：', err.message)
  }
}

/**
 * 鉴权中间件：所有业务端点的闸门。
 * 挂载顺序是关键——必须放在 /api/auth 路由之后，登录接口本身不能要求已登录。
 *
 * ===== 双凭证设计 =====
 * Authorization: Bearer 后面跟两种东西，按前缀分流：
 *   - sk-开头  → API Key（给脚本/程序用，见 api-keys.js）
 *   - 其他     → 登录 session token（给人/浏览器用）
 * 两条路最终都把身份挂到 req.user 上，下游接口不感知凭证类型差异；
 * 需要区分的场景（如 key 管理接口只许本人浏览器操作）读 req.user.authType。
 */
function requireAuth(req, res, next) {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (!token) return res.status(401).json({ error: '未登录，请先登录' })

  // ---- 分支一：API Key ----
  if (token.startsWith('sk-')) {
    const apiKeyAuth = require('./api-keys') // 函数内 require 避免 auth.js <-> api-keys.js 循环依赖
    const hit = apiKeyAuth.authenticateApiKey(token)
    if (!hit) return res.status(401).json({ error: 'API Key 无效或已吊销' })
    // key 只绑 userId，username/role/disabled 现查一次（审计、日志、权限、停用判断都要用）
    // 多查一列 disabled：账号被停用后 key 也必须立刻失效，不能只挡 session 那条路
    const user = db.prepare('SELECT id, username, role, disabled FROM users WHERE id = ?').get(hit.userId)
    if (!user) return res.status(401).json({ error: 'API Key 归属用户不存在' })
    if (user.disabled) return denyDisabled(req, res, { token, authType: 'api-key', userId: user.id, username: user.username })
    req.user = { userId: user.id, username: user.username, role: user.role, token: null, authType: 'api-key' }
    publishIdentity(req.user)
    return next()
  }

  // ---- 分支二：登录 session（原有逻辑不变） ----
  // 多查一列 u.disabled：停用账号的会话也要在闸门这里被拦下并撤销
  const row = db.prepare(`
    SELECT s.token, s.expires_at, u.id AS user_id, u.username, u.role, u.disabled
    FROM sessions s JOIN users u ON u.id = s.user_id
    WHERE s.token = ?
  `).get(token)
  if (!row) return res.status(401).json({ error: '登录状态无效，请重新登录' })
  if (row.expires_at < Date.now()) {
    revokeSession(token) // 过期顺手清掉，不留给定时任务
    return res.status(401).json({ error: '登录已过期，请重新登录' })
  }
  if (row.disabled) return denyDisabled(req, res, { token, authType: 'session', userId: row.user_id, username: row.username })
  req.user = { userId: row.user_id, username: row.username, role: row.role, token, authType: 'session' }
  publishIdentity(req.user)
  next()
}

const authRouter = express.Router()

// ============ 限流状态（内存） ============
// 为什么放内存而不是入库：这是"当前这波尝试"的短期状态，进程重启即清空恰好是我们要的
// （否则攻击者故意打满计数、等你重启后还锁着）。代价是多实例不共享——单机够用；
// 真要多实例时换成 Redis 或一张 login_attempts 表，调用点不变。
const attempts = new Map() // `${ip}|${username}` -> { fails, firstAt, lockedUntil }

/** 用户名统一小写：否则换 Baoyu / BAOYU 轮着试就能绕过计数 */
//生成一个唯一标识，用来精准区分是谁在尝试登录那个账号，从而实现精准的防爆破技术
//为什么是ip|username
//如果只用IP，那么如果是公司或者学校的公共出口IP，黑客故意输错密码，那么整个公司的员工都无法登录了，
// 如果只用用户名锁：黑客可以恶意疯狂的输错密码，导致真正的用户侧底锁死无法登录。
function attemptKey(req, username) {
  return `${req.ip || 'unknown'}|${String(username).toLowerCase()}`
}

/** 清理窗口外的记录，避免 Map 被大量随机用户名撑爆（每个 IP 一次尝试一条） */
function pruneAttempts() {
  const now = Date.now()
  for (const [key, rec] of attempts) {
    if ((!rec.lockedUntil || rec.lockedUntil <= now) && now - rec.firstAt > LOGIN_WINDOW_MS) attempts.delete(key)
  }
}
setInterval(pruneAttempts, 5 * 60 * 1000).unref() // unref：别让定时器拖住进程退出

/**
 * 把锁定记录的剩余时间换算成秒，供 Retry-After 响应头和前端提示使用。
 * 至少返回 1，避免向下取整成 0 让客户端误以为已解锁。
 *
 * @param {{lockedUntil: number}} rec 登录失败计数记录
 * @returns {number} 还需等待的秒数
 */
function retryAfterSeconds(rec) {
  return Math.max(1, Math.ceil((rec.lockedUntil - Date.now()) / 1000))
}

// 注册按 IP 小时窗口限流：验证脚本一次跑会注册好几个账号，所以上限给得比较宽松，
// 目的是挡住脚本批量刷号，不是挡住正常用户
//为什么用 Map 而不用 {} ？因为如果IP是'__proto__'，那么{}会报错，因为__proto__是保留字，不能作为键名
// 所以用Map可以避免这个问题，因为Map的键可以是任意类型，包括字符串
const registerHits = new Map() // ip -> 时间戳数组
/**
 * 判断该 IP 本轮小时窗口内是否还能注册。
 * 顺带把过期时间戳过滤掉（滑动窗口），保证 Map 里的数组不会无限增长。
 *
 * @param {string} ip 请求来源 IP
 * @returns {boolean} true = 未超上限，允许注册
 */
function registerAllowed(ip) {
  const now = Date.now()
  //从Map中取出该IP的所有注册时间戳，过滤掉过期的，保留当前小时窗口内的注册时间戳
  const hits = (registerHits.get(ip) || []).filter(t => now - t < 3600 * 1000)
  //把过滤过期后的新数组，重新塞回去,保证了registerHits这个Map占用的内存不回无限膨胀
  registerHits.set(ip, hits)
  //返回该IP是否还能注册
  return hits.length < REGISTER_MAX_PER_HOUR
}


// 用户名规则收紧：它将来会出现在文件归属、日志里，自由放行会塞进各种脏字符
//a-z是允许a-z的小写字母，A-Z是允许A-Z的大写字母，0-9是允许0-9的数字，_是允许_的下划线，-是允许-的短横线，{3,32}是允许3~32个字符
const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/

/**
 * POST /api/auth/register —— 注册并直接下发登录 token。
 * 校验顺序：IP 限流 → 用户名格式 → 密码长度 → 重名，任何一步失败都提前返回；
 * 成功后立即建会话，省掉前端再调一次登录。
 */
authRouter.post('/register', (req, res) => {
  const username = String(req.body?.username || '').trim()
  const password = String(req.body?.password || '')
  if (!registerAllowed(req.ip || 'unknown')) {
    log.warn('[auth] 注册被限流', { ip: req.ip })
    return res.status(429).json({ error: `注册过于频繁，请稍后再试（每小时上限 ${REGISTER_MAX_PER_HOUR} 个）` })
  }
  if (!USERNAME_RE.test(username)) {
    return res.status(400).json({ error: '用户名只能包含字母、数字、_ 或 -，长度 3~32' })
  }
  if (password.length < 6) {
    return res.status(400).json({ error: '密码至少 6 位' })
  }

  // ===== 邀请码闸门：只对非默认租户生效，默认租户零回归 =====
  // 分库后新租户靠「首个注册者当 admin」启动，公网环境谁先注册谁就是老板。
  // 平台管理员创建租户时可以设置邀请码；设了之后所有人都必须带码才能注册。
  const isTenant = Boolean(req.tenantId && req.tenantId !== 'default')
  if (isTenant) {
    if (inviteBlocked(req)) {
      log.warn('[auth] 邀请码尝试过于频繁', { ip: req.ip, tenant: req.tenantId })
      return res.status(429).json({ error: `邀请码尝试过于频繁，请 ${Math.ceil(INVITE_WINDOW_MS / 60000)} 分钟后再试` })
    }
    const inviteCode = req.body?.inviteCode || req.headers['x-tenant-invite']
    const invite = tenant.verifyTenantInvite(req.tenantId, inviteCode)
    if (invite.required && !invite.ok) {
      noteInviteFail(req)
      recordAudit({
        actor: username, action: 'auth.register_invite_rejected', target: req.tenantId, ip: req.ip,
        detail: { tenant: req.tenantId }
      })
      // 不区分「没带码」和「码错了」，避免告诉攻击者哪一半猜对了
      return res.status(403).json({ error: '该租户需要邀请码，请向管理员索取', inviteRequired: true })
    }
  }

  // 校验用户名是否已被占用
  const exists = db.prepare('SELECT id FROM users WHERE username = ?').get(username)
  if (exists) return res.status(409).json({ error: '用户名已被占用' })
    //randomUUID生成一个全局唯一的UUID，作为用户的ID，比自增的数字ID更安全
  const id = crypto.randomUUID()

  // ===== 租户内 RBAC：租户库的第一个注册用户自动成为该租户管理员 =====
  // 为什么这样做：默认租户的 admin 由启动时 ADMIN_USERNAME 环境变量引导（见 index.js），
  // 但租户是运行时动态创建的，不可能给每个租户配一个环境变量。所以租户采用
  // 「首个注册者即管理员」(first-user-wins)，和大多数自托管系统的引导方式一致。
  //
  // 零回归：默认租户 req.tenantId === 'default'，走原来的 INSERT（不含 role），
  // role 靠 v2 迁移的 DEFAULT 'user' + env 引导，行为逐字节不变。
  //
  // 并发安全：用单条 INSERT ... SELECT CASE 原子判断，而不是先 COUNT 再 INSERT。
  // 两个请求同时注册时，SQLite 串行化写，只有第一条看到 users 为空 → 只有一个 admin。
  // 首条语句里的 COUNT 子查询读的是同一快照，不会出现两个 admin。
  let role = 'user'
  if (isTenant) {
    db.prepare(`INSERT INTO users (id, username, password_hash, role, created_at)
      SELECT ?, ?, ?, CASE WHEN (SELECT COUNT(*) FROM users) = 0 THEN 'admin' ELSE 'user' END, ?`)
      .run(id, username, hashPassword(password), Date.now())
    role = db.prepare('SELECT role FROM users WHERE id = ?').get(id).role
  } else {
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, username, hashPassword(password), Date.now())
  }
    //注册成功之后才将这个IP的这次请求的时间戳添加到Map中
  registerHits.get(req.ip || 'unknown')?.push(Date.now())
  if (isTenant) clearInviteFails(req)
  // 记录注册事件，用于统计（租户首用户的 role=admin 也进审计，便于追溯谁是先驱管理员）
  recordAudit({ userId: id, actor: username, action: 'auth.register', target: username, ip: req.ip, detail: { role, tenant: req.tenantId || 'default' } })
  //注册成功并签发凭证
  res.json({ ok: true, token: createSession(id), user: { userId: id, username, role } })
})

/**
 * POST /api/auth/login —— 账号密码登录。
 * 流程：先查锁定状态（锁定期内正确密码也拒绝）→ 校验密码 → 失败累加计数/成功清零并发 token。
 * 用户不存在与密码错误返回同一句提示，避免暴露哪些用户名真实存在。
 */
authRouter.post('/login', (req, res) => {
  const username = String(req.body?.username || '').trim()
  const password = String(req.body?.password || '')
  //生成一个IP|用户名的键，作为登录失败计数记录的键,用于接下来查询和更新登录失败计数
  const key = attemptKey(req, username)

  // 1) 先看是否在锁定期：锁定期间连正确密码也拒绝，
  //    否则"密码试对了就放行"等于把锁定变成密码校验器，攻击者照样能爆破
  const rec = attempts.get(key)
  if (rec?.lockedUntil && rec.lockedUntil > Date.now()) {
    const wait = retryAfterSeconds(rec)
    log.warn('[auth] 登录被拦截（锁定中）', { ip: req.ip, username, retryAfter: wait })
    recordAudit({
      actor: username, action: 'auth.login_blocked', target: username, ip: req.ip,
      detail: { retryAfter: wait, fails: rec.fails }
    })
    res.setHeader('Retry-After', wait)
    return res.status(429).json({ error: `尝试次数过多，请 ${Math.ceil(wait / 60)} 分钟后再试` })
  }

  const user = db.prepare('SELECT id, username, password_hash, role FROM users WHERE username = ?').get(username)
  // 用户不存在和密码错误返回同一句话：提示"用户不存在"等于告诉攻击者哪些用户名是真实的
  if (!user || !verifyPassword(password, user.password_hash)) {
    const now = Date.now()
    //如果还是被锁定期，并且第一次失败的时间在锁定期窗口内，直接返回。如果不在创建一个新的清零的记录
    const next = rec && now - rec.firstAt <= LOGIN_WINDOW_MS
      ? rec
      : { fails: 0, firstAt: now, lockedUntil: 0 }
      //失败次数+1
    next.fails += 1
    //如果失败次数超限，则锁定
    if (next.fails >= LOGIN_MAX_FAILS) {
      //新的锁定时间是当前时间加上锁定时间
      next.lockedUntil = now + LOGIN_LOCK_MS
      log.warn('[auth] 登录失败次数超限，已锁定', { ip: req.ip, username, fails: next.fails, lockMs: LOGIN_LOCK_MS })
      recordAudit({
        userId: user?.id, actor: username, action: 'auth.login_locked', target: username, ip: req.ip,
        detail: { fails: next.fails, lockMinutes: Math.round(LOGIN_LOCK_MS / 60000) }
      })
    } else {
      recordAudit({
        userId: user?.id, actor: username, action: 'auth.login_failed', target: username, ip: req.ip,
        detail: { fails: next.fails, remaining: LOGIN_MAX_FAILS - next.fails }
      })
    }
    attempts.set(key, next)
    return res.status(401).json({ error: '用户名或密码错误' })
  }

  // 2) 成功：清掉计数，记一条登录审计
  attempts.delete(key)
  recordAudit({ userId: user.id, actor: user.username, action: 'auth.login', target: user.username, ip: req.ip })
  res.json({ ok: true, token: createSession(user.id), user: { userId: user.id, username: user.username, role: user.role } })
})

/**
 * POST /api/auth/logout —— 登出。
 * 不要求已登录（token 无效也照样返回 ok），只是把出示的 session 行删掉，
 * 删完该 token 立即失效；API Key 不在 sessions 表，这里不处理。
 *
 * 单点登出（方向 B）：登出的用户若有 SSO 身份映射且签发方配置了 logoutUrl，
 * 反通道通知客户门户清掉它自己的登录态（fire-and-forget，失败不影响本地登出）。
 * 惰性 require：sso.js 顶部依赖本模块，顶层 require 会形成循环加载
 * （auth 加载中拿到的 sso 导出是未初始化的部分），运行时取则两边都已就绪。
 */
authRouter.post('/logout', (req, res) => {
  const header = req.headers.authorization || ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''
  if (token) {
    const row = db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token)
    revokeSession(token)
    if (row) {
      try {
        void require('./sso').notifyBackChannelLogout(row.user_id)
      } catch (err) {
        log.warn('[auth] SSO 登出通知调度失败（不影响本地登出）', { error: err?.message || String(err) })
      }
    }
  }
  res.json({ ok: true })
})

/**
 * GET /api/auth/me —— 回显当前登录身份，前端启动时用它判断是否还有效登录。
 * 挂在 requireAuth 后面，能走到这里说明凭证（session 或 API Key）已通过闸门。
 */
authRouter.get('/me', requireAuth, (req, res) => {
  // role 一并返回：前端据此决定是否显示「管理」页签，不用再猜
  res.json({ ok: true, user: { userId: req.user.userId, username: req.user.username, role: req.user.role } })
})

module.exports = { authRouter, requireAuth, hashPassword, verifyPassword, createSession, revokeSession }
