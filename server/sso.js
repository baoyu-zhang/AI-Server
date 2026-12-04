/**
 * sso.js —— 客户门户免登录（票据交换 / ticket exchange）
 *
 * ===== 解决什么问题 =====
 * 客户系统接入后，员工不想也不该在我们的登录页再注册/输一次密码。
 * 正确形态是：客户门户证明"这个人是谁"（它自己已有登录态），
 * 我们只验证这个证明，然后建/找本地用户并签发 session。
 *
 * ===== 为什么是自绘票据而不是 JWT 依赖 =====
 * 和 auth.js 的取舍一致：不引入 jsonwebtoken 依赖。票据格式
 * `base64url(payload).base64url(HMAC-SHA256(payload))`，签发方是客户系统
 * （持有共享密钥），我们是验证方。payload 是 JSON，客户侧十几行代码就能签。
 *
 * ===== 安全设计 =====
 * ① 签名比对走 timingSafeEqual，防计时攻击逐字节猜密钥；
 * ② exp 必须在「now ~ now + SSO_TICKET_TTL_S」区间内——不但要求没过期，
 *    还拒绝超长有效期，防止签发方图省事发"一年期票据"变成永久登录；
 * ③ iat 允许 60 秒时钟偏差，但不接受明显来自未来的票据；
 * ④ jti 必填 + sso_used_tickets 表防重放：票据是一次性的，
 *    被中间人截获也不能换出第二个 session；
 * ⑤ 失败按 IP 计数限流，防止拿我们的验证端点爆破客户系统的密钥；
 * ⑥ SSO 用户的密码哈希来自随机字节——客户侧不知道、用户不知道，
 *    密码登录事实上不可用，认证权完全交给票据签发方；
 * ⑦ SSO 建的用户 role 恒为 'user'，绝不通过票据通道自动成为 admin。
 *
 * ===== 与多租户的关系 =====
 * sso_identities 在租户库内（db.js Proxy 按 ALS 路由），所以同一个外部用户
 * 在不同租户里是不同的本地用户——身份映射跟着租户走，和 users 表一致。
 *
 * ===== 客户侧怎么签（示例） =====
 *   const payload = { iss: 'oa', sub: 'emp-1001', name: '张三',
 *     iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000)+120,
 *     jti: crypto.randomUUID() }
 *   const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
 *   const mac  = crypto.createHmac('sha256', SECRET).update(body).digest('base64url')
 *   const ticket = `${body}.${mac}`
 *   // POST /api/auth/sso  {"ticket": ticket}  →  { ok, token, user }
 */
const crypto = require('node:crypto')
const express = require('express')
const db = require('./db')
const { log } = require('./logger')
const { recordAudit } = require('./audit')
const { hashPassword, createSession } = require('./auth')

const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/ // 与 auth.js 注册口径一致
const TICKET_MAX_BYTES = 8 * 1024 // 票据就是一小段 JSON，8KB 上限足够且防滥用
const CLOCK_SKEW_S = 60 // 签发方与我们时钟的允许偏差
const DEFAULT_TICKET_TTL_S = 300 // 票据最大有效期：默认 5 分钟，单向短票

// 票据校验失败按 IP 计数：和 auth.js 邀请码闸门同一套模式，重启即清零
const SSO_MAX_FAILS = Number(process.env.SSO_MAX_FAILS || 20)
const SSO_FAIL_WINDOW_MS = Number(process.env.SSO_FAIL_WINDOW_MS || 15 * 60 * 1000)
const ssoFails = new Map() // ip -> [timestamp, ...]

function ssoFailAttempts(ip) {
  const now = Date.now()
  const recent = (ssoFails.get(ip) || []).filter(t => now - t < SSO_FAIL_WINDOW_MS)
  if (recent.length) ssoFails.set(ip, recent)
  else ssoFails.delete(ip)
  return recent
}
function ssoBlocked(ip) {
  return ssoFailAttempts(ip).length >= SSO_MAX_FAILS
}
function noteSsoFail(ip) {
  const list = ssoFails.get(ip) || []
  list.push(Date.now())
  ssoFails.set(ip, list)
}

/**
 * 读取签发方配置。每次请求现读而不是模块级缓存：
 * 测试要在运行中改 SSO_ISSUERS；生产配置错误也能通过日志即时暴露。
 * 格式：SSO_ISSUERS='[{"iss":"oa","secret":"...","logoutUrl":"https://oa.../sso/logout-callback"}]'
 * logoutUrl 可选：配置后我们这边的登出会反通道通知客户门户（单点登出方向 B）。
 */
function getIssuers() {
  const raw = String(process.env.SSO_ISSUERS || '').trim()
  if (!raw) return []
  try {
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) throw new Error('not an array')
    return arr
      .filter(x => x && typeof x.iss === 'string' && x.iss && typeof x.secret === 'string' && x.secret)
      .map(x => {
        const out = { iss: x.iss, secret: x.secret }
        if (typeof x.logoutUrl === 'string' && /^https?:\/\//i.test(x.logoutUrl)) out.logoutUrl = x.logoutUrl
        return out
      })
  } catch (err) {
    log.warn('[sso] SSO_ISSUERS 配置无法解析，SSO 端点按未启用处理', { error: err.message })
    return []
  }
}

/**
 * 校验票据。返回 { ok:true, issuer, payload } 或 { ok:false, reason }。
 * 纯函数（只依赖入参与环境变量），方便单测覆盖每条拒绝路径。
 */
function verifyTicket(ticket, issuers, now = Date.now()) {
  if (typeof ticket !== 'string' || !ticket || Buffer.byteLength(ticket) > TICKET_MAX_BYTES) {
    return { ok: false, reason: '票据格式非法' }
  }
  const parts = ticket.split('.')
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, reason: '票据格式非法' }
  }
  let payload
  try {
    payload = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  } catch {
    return { ok: false, reason: '票据载荷不可解析' }
  }
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: '票据载荷不可解析' }
  }
  const issuer = issuers.find(i => i.iss === payload.iss)
  if (!issuer) {
    return { ok: false, reason: '未知的签发方', payload }
  }
  const expected = crypto.createHmac('sha256', issuer.secret).update(parts[0]).digest()
  const got = Buffer.from(parts[1], 'base64url')
  if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
    return { ok: false, reason: '票据签名不匹配', payload }
  }
  const ttlS = Number(process.env.SSO_TICKET_TTL_S || DEFAULT_TICKET_TTL_S)
  const exp = Number(payload.exp)
  if (!Number.isFinite(exp) || exp * 1000 <= now) {
    return { ok: false, reason: '票据已过期', payload }
  }
  if (exp * 1000 > now + ttlS * 1000) {
    return { ok: false, reason: '票据有效期超过上限', payload }
  }
  const iat = Number(payload.iat)
  if (Number.isFinite(iat) && iat * 1000 > now + CLOCK_SKEW_S * 1000) {
    return { ok: false, reason: '票据签发时间在未来', payload }
  }
  if (typeof payload.jti !== 'string' || !payload.jti) {
    return { ok: false, reason: '票据缺少 jti（防重放必需）', payload }
  }
  if (typeof payload.sub !== 'string' || !payload.sub.trim()) {
    return { ok: false, reason: '票据缺少 sub（外部用户标识）', payload }
  }
  return { ok: true, issuer, payload }
}

/** 外部标识 → 合法本地用户名片段：只留 [a-z0-9_-]，其余压成 - */
function sanitizeNamePart(raw, maxLen) {
  const cleaned = String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
  return cleaned
}

/** 确定性的「外部用户 → 本地用户名」映射：同一外部用户永远映射到同一个用户名 */
function buildUsername(iss, sub) {
  let name = `sso-${sanitizeNamePart(iss, 8)}-${sanitizeNamePart(sub, 20)}`
  name = name.replace(/^-+|-+$/g, '').slice(0, 28)
  if (!USERNAME_RE.test(name)) name = `sso-user-${sanitizeNamePart(sub, 12) || 'x'}`
  if (!USERNAME_RE.test(name)) name = 'sso-user'
  return name
}

/**
 * 按外部身份找/建本地用户。返回 { user, created }。
 * ① 身份映射表命中且用户在 → 直接返回（幂等，第二次登录是"老用户"）；
 * ② 映射在但用户被删 → 清掉孤儿映射重新建（users 删除带 CASCADE，
 *    但 sso_identities 在独立表里，必须自己清）；
 * ③ 映射不在 → 建用户（随机密码哈希 + role=user）并落映射。
 * 注意：这里不处理 disabled——那是登录闸门的事，见 handleSsoLogin。
 */
function findOrCreateUser(iss, sub, displayName = '') {
  const ident = db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND external_id = ?').get(iss, sub)
  if (ident) {
    const u = db.prepare('SELECT id, username, role, disabled FROM users WHERE id = ?').get(ident.user_id)
    if (u) return { user: u, created: false }
    log.warn('[sso] 身份映射指向已删除的用户，重建映射', { iss, sub: String(sub).slice(0, 64) })
    db.prepare('DELETE FROM sso_identities WHERE issuer = ? AND external_id = ?').run(iss, sub)
  }
  const id = crypto.randomUUID()
  let username = buildUsername(iss, sub)
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(username)) {
    // 极小概率：与手工注册用户或另一映射撞名。换随机后缀，宁可名字丑也不报错
    username = `${username.slice(0, 24)}-${crypto.randomBytes(3).toString('hex')}`
  }
  db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, username, hashPassword(crypto.randomBytes(32).toString('hex')), 'user', Date.now())
  db.prepare('INSERT INTO sso_identities (issuer, external_id, user_id, display_name, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(iss, sub, id, String(displayName || '').slice(0, 64), Date.now())
  return { user: { id, username, role: 'user', disabled: 0 }, created: true }
}

/**
 * 票据一次性消费：jti 落库，撞 UNIQUE 主键即视为重放。
 * 顺手清掉已过期记录，表不会无限膨胀。
 */
function consumeTicket(payload) {
  const now = Date.now()
  db.prepare('DELETE FROM sso_used_tickets WHERE exp < ?').run(now)
  db.prepare('INSERT INTO sso_used_tickets (jti, exp) VALUES (?, ?)')
    .run(String(payload.jti), Number(payload.exp) * 1000)
}

/**
 * GET / POST /api/auth/sso —— 票据换 session。
 * GET 带 redirect 参数时走 302（token 放在 #fragment 里，不会出现在
 * Referer/服务端日志里）；POST 或 GET 无 redirect 返回 JSON。
 */
async function handleSsoLogin(req, res) {
  const issuers = getIssuers()
  if (!issuers.length) {
    return res.status(503).json({ error: 'SSO 未启用：服务端未配置 SSO_ISSUERS' })
  }
  if (ssoBlocked(req.ip || 'unknown')) {
    log.warn('[sso] 票据尝试过于频繁', { ip: req.ip })
    return res.status(429).json({ error: `尝试过于频繁，请 ${Math.ceil(SSO_FAIL_WINDOW_MS / 60000)} 分钟后再试` })
  }
  const ticket = String(req.body?.ticket || req.query?.ticket || '')
  const v = verifyTicket(ticket, issuers)
  if (!v.ok) {
    noteSsoFail(req.ip || 'unknown')
    log.warn('[sso] 票据校验失败', { reason: v.reason, ip: req.ip, iss: v.payload?.iss || '' })
    recordAudit({
      actor: String(v.payload?.sub || '').slice(0, 64),
      action: 'auth.sso_rejected',
      target: String(v.payload?.iss || '').slice(0, 64),
      ip: req.ip,
      detail: { reason: v.reason }
    })
    return res.status(401).json({ error: `SSO 票据无效：${v.reason}` })
  }
  const { issuer, payload } = v
  try {
    consumeTicket(payload)
  } catch {
    // jti 已存在 = 票据被用过。统一口径 401，不区分"签名错"和"重放"，避免帮攻击者区分
    noteSsoFail(req.ip || 'unknown')
    log.warn('[sso] 票据重放被拒绝', { iss: issuer.iss, jti: payload.jti, ip: req.ip })
    recordAudit({ actor: String(payload.sub).slice(0, 64), action: 'auth.sso_replay', target: issuer.iss, ip: req.ip, detail: { jti: payload.jti } })
    return res.status(401).json({ error: 'SSO 票据无效：票据已被使用' })
  }

  const { user, created } = findOrCreateUser(issuer.iss, payload.sub, payload.name)
  if (user.disabled) {
    // 账号被管理员停用：映射还在，但不能再换 session——与 requireAuth 的停用口径一致
    log.warn('[sso] 已停用账号的票据登录被拒绝', { userId: user.id, iss: issuer.iss })
    recordAudit({ userId: user.id, actor: user.username, action: 'auth.sso_disabled_rejected', target: issuer.iss, ip: req.ip, detail: {} })
    return res.status(403).json({ error: '账号已停用，请联系管理员' })
  }
  const token = createSession(user.id)
  recordAudit({
    userId: user.id,
    actor: user.username,
    action: created ? 'auth.sso_register' : 'auth.sso_login',
    target: issuer.iss,
    ip: req.ip,
    detail: { externalId: String(payload.sub).slice(0, 64), jti: String(payload.jti).slice(0, 64) }
  })
  log.info('[sso] 票据登录成功', { userId: user.id, created, iss: issuer.iss })

  const body = { ok: true, token, user: { userId: user.id, username: user.username, role: user.role }, created }
  const redirect = String(req.query?.redirect || '')
  if (req.method === 'GET' && redirect) {
    // 只接受站内相对路径：必须以 / 开头、不能是 //（协议相对=跳外站）、不带反斜杠
    if (redirect.startsWith('/') && !redirect.startsWith('//') && !redirect.includes('\\')) {
      return res.redirect(302, `${redirect}#sso_token=${encodeURIComponent(token)}`)
    }
    log.warn('[sso] redirect 参数非站内路径，忽略并返回 JSON', { redirect: redirect.slice(0, 128) })
  }
  return res.status(200).json(body)
}

const ssoRouter = express.Router()
ssoRouter.post('/sso', handleSsoLogin)
ssoRouter.get('/sso', handleSsoLogin)
ssoRouter.post('/sso/logout', handleSsoLogout)

/**
 * ===== 单点登出（方向 A）：客户门户登出 → 通知我们作废 session =====
 *
 * 客户门户在员工登出时，用同一把 secret 签一张登出票据
 * （payload 同登录票据：iss/sub/iat/exp/jti），POST 到本端点。
 * 我们按 sub 找到映射的本地用户，删除其**全部** session——
 * 该用户所有已登录的浏览器/设备同时失效，这才是"单点"登出。
 *
 * 注意口径：只删 sessions，不动 API Key（API Key 是服务间凭证，
 * 生命周期归管理台管，跟着员工登出走会打断客户系统的后台集成）。
 *
 * 票据校验与登录同一套规则（验签/有效期/jti 防重放）；
 * 重复投递同一登出票 → 401（已被消费）。身份未命中也返回 ok+revoked:0
 * ——登出是幂等操作，且不向调用方泄露"这个外部用户存不存在"。
 */
async function handleSsoLogout(req, res) {
  const issuers = getIssuers()
  if (!issuers.length) {
    return res.status(503).json({ error: 'SSO 未启用：服务端未配置 SSO_ISSUERS' })
  }
  if (ssoBlocked(req.ip || 'unknown')) {
    return res.status(429).json({ error: `尝试过于频繁，请 ${Math.ceil(SSO_FAIL_WINDOW_MS / 60000)} 分钟后再试` })
  }
  const ticket = String(req.body?.ticket || req.query?.ticket || '')
  const v = verifyTicket(ticket, issuers)
  if (!v.ok) {
    noteSsoFail(req.ip || 'unknown')
    log.warn('[sso] 登出票据校验失败', { reason: v.reason, ip: req.ip, iss: v.payload?.iss || '' })
    recordAudit({
      actor: String(v.payload?.sub || '').slice(0, 64),
      action: 'auth.sso_logout_rejected',
      target: String(v.payload?.iss || '').slice(0, 64),
      ip: req.ip,
      detail: { reason: v.reason }
    })
    return res.status(401).json({ error: `SSO 登出票据无效：${v.reason}` })
  }
  const { issuer, payload } = v
  try {
    consumeTicket(payload)
  } catch {
    noteSsoFail(req.ip || 'unknown')
    log.warn('[sso] 登出票据重放被拒绝', { iss: issuer.iss, jti: payload.jti, ip: req.ip })
    return res.status(401).json({ error: 'SSO 登出票据无效：票据已被使用' })
  }
  const ident = db.prepare('SELECT user_id FROM sso_identities WHERE issuer = ? AND external_id = ?')
    .get(issuer.iss, payload.sub)
  let revoked = 0
  if (ident) {
    const r = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(ident.user_id)
    revoked = Number(r?.changes || 0)
    recordAudit({
      userId: ident.user_id,
      action: 'auth.sso_logout',
      target: issuer.iss,
      ip: req.ip,
      detail: { externalId: String(payload.sub).slice(0, 64), revoked }
    })
    log.info('[sso] 单点登出：已作废该用户全部 session', { userId: ident.user_id, revoked, iss: issuer.iss })
  } else {
    log.info('[sso] 单点登出：外部身份无映射，幂等返回', { iss: issuer.iss, sub: String(payload.sub).slice(0, 64) })
  }
  return res.status(200).json({ ok: true, revoked })
}

/**
 * ===== 单点登出（方向 B）：我们这边登出 → 反通道通知客户门户 =====
 *
 * 本地用户登出时，若该用户有 SSO 身份映射、且签发方配置了 logoutUrl，
 * 就 POST 一条签名通知过去，让客户门户把它自己的登录态一并清掉。
 *
 * 通知格式：POST JSON
 *   { event:'logout', iss:'ai-server', sub:<externalId>, userId, jti, ts }
 * 请求头 X-SSO-Signature: sha256=<HMAC-SHA256(bodyHex 输入为原始 body)>
 * 客户门户用同一把 secret 验签（和 webhook 的 X-Signature 同一风格）。
 *
 * 设计取舍：
 * ① fire-and-forget：通知失败只写日志，不阻塞、不回滚本地登出——
 *    本地登出已经生效，通知重试是客户门户侧的实现细节（收方幂等即可）；
 * ② 不做 webhook 那套内网 SSRF 拦截：logoutUrl 由管理员配置，
 *    指向的往往就是客户内网门户，拦截反而没法用；
 * ③ jti 每次随机——登出通知允许重复收到，收方按 userId 清态即可。
 */
const LOGOUT_NOTIFY_TIMEOUT_MS = Number(process.env.SSO_LOGOUT_NOTIFY_TIMEOUT_MS || 5000)

async function notifyBackChannelLogout(userId) {
  const issuers = getIssuers()
  if (!issuers.length) return { notified: false, reason: 'disabled' }
  const ident = db.prepare('SELECT issuer, external_id FROM sso_identities WHERE user_id = ?').get(userId)
  if (!ident) return { notified: false, reason: 'no-identity' }
  const issuer = issuers.find(i => i.iss === ident.issuer)
  if (!issuer?.logoutUrl) return { notified: false, reason: 'no-logout-url' }

  const payload = {
    event: 'logout',
    iss: 'ai-server',
    sub: ident.external_id,
    userId,
    jti: crypto.randomUUID(),
    ts: Math.floor(Date.now() / 1000)
  }
  const body = JSON.stringify(payload)
  const signature = 'sha256=' + crypto.createHmac('sha256', issuer.secret).update(body).digest('hex')
  try {
    const resp = await fetch(issuer.logoutUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-SSO-Signature': signature },
      body,
      signal: AbortSignal.timeout(LOGOUT_NOTIFY_TIMEOUT_MS)
    })
    log.info('[sso] 登出反通道通知已发送', { userId, iss: issuer.iss, status: resp.status })
    return { notified: true, status: resp.status }
  } catch (err) {
    log.warn('[sso] 登出反通道通知失败（本地登出不受影响）', {
      userId, iss: issuer.iss, url: issuer.logoutUrl, error: err?.message || String(err)
    })
    return { notified: false, reason: 'error' }
  }
}

module.exports = {
  ssoRouter,
  handleSsoLogin,
  handleSsoLogout,
  notifyBackChannelLogout,
  verifyTicket,
  signTicket,
  findOrCreateUser,
  buildUsername,
  getIssuers
}

/**
 * 签票辅助（导出给客户侧参考实现/测试用，服务本身不调用）：
 * @example signTicket({ iss:'oa', sub:'emp-1', iat, exp, jti }, SECRET)
 */
function signTicket(payload, secret) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${mac}`
}
