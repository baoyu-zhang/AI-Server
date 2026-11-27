/**
 * tenant-resolve.js —— 阶段 2a：把 HTTP 请求绑定到租户库
 *
 * ===== 挂载位置（决定成败）=====
 * 必须挂在 attachRequestContext 之后、/api/auth 之前。原因：
 *   - attachRequestContext 建了 ALS 作用域，这里才能用 setContext 写入 tenantId；
 *   - 登录接口要在「正确的库」里查用户——带 acme 租户头登录，就查 acme 库的用户表；
 *   - requireAuth 在更后面，它查 session 时也会自动落到同一个库。
 *
 * ===== 零回归的结构保证 =====
 * 没有租户标识的请求 → tenantId = default → 路由代理走原来的 app.db。
 * 现有前端、脚本、CLI 都不带租户头，所以升级后它们的行为逐字节不变。
 *
 * ===== 租户从哪来 =====
 * 两个来源，优先级从高到低：
 *   ① X-Tenant-Id 请求头：显式、好测试、适合脚本/内部调用；
 *   ② Host 子域名：SaaS 形态（acme.example.com），需开 TENANT_HOST_MODE=1。
 * 都不带 → 默认租户。
 *
 * ===== 安全边界（很重要）=====
 * 阶段 2a 只做「路由到哪个库」，**不做租户级鉴权**。也就是说：
 * 带了 acme 头 + 默认库的 token，会在 acme 库里查这个 token —— 查不到 → 401。
 * 租户之间是天然隔离的（token/api_key 都存在各自库里，跨库查不到），
 * 但「谁能注册/停用租户」由租户管理接口单独把关（只允许默认库的 admin）。
 */
const tenant = require('./tenant')
const runtime = require('./runtime')

const HOST_MODE = process.env.TENANT_HOST_MODE === '1'
// 生产建议设置：只接受 *.BASE_DOMAIN 的 Host 作为租户入口。
// 不设时沿用老行为（任何域名的第一段都当租户），本地开发/既有测试零回归；
// 但公网部署不设等于「任意 Host 头都能选租户」，必须配合 TENANT_HOST_MODE 一起配。
const BASE_DOMAIN = String(process.env.TENANT_BASE_DOMAIN || '')
  .trim().toLowerCase().replace(/^\.+|\.+$/g, '')
// 保留的主机名前缀：这些不是租户，不能解析，否则 www/api 会变成奇怪的租户
const RESERVED_HOSTS = new Set(['www', 'api', 'app', 'admin', 'localhost', 'test', 'static'])

/**
 * 从 Host 里取子域名。只取第一段，且必须是保留字之外的合法租户 id。
 * acme.example.com → acme；example.com / localhost:3000 → null。
 * 设了 TENANT_BASE_DOMAIN 时只认 *.base.domain（且只允许一级子域名）。
 */
function tenantFromHost(host) {
  if (!host) return null
  // IPv6 字面量（[::1]:3000）先排除，不能当域名切
  if (String(host).startsWith('[')) return null
  const hostname = String(host).split(':')[0].toLowerCase()
  // IPv4 不是域名：127.0.0.1 会被切成 ['127','0','0','1']，
  // 第一段 '127' 恰好合法 → 误判成租户 127 → 404。
  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) return null

  let sub
  if (BASE_DOMAIN) {
    const suffix = '.' + BASE_DOMAIN
    if (!hostname.endsWith(suffix)) return null
    sub = hostname.slice(0, -suffix.length)
    if (!sub || sub.includes('.')) return null // 只接受一级子域名
  } else {
    const parts = hostname.split('.')
    if (parts.length < 3) return null // 没有子域名（example.com / localhost）
    sub = parts[0]
  }
  if (RESERVED_HOSTS.has(sub)) return null
  return tenant.TENANT_ID_RE.test(sub) ? sub : null
}

/** 给启动日志和 /api/health 用：当前租户入口配置，便于运维一眼确认「生产是否真的锁了域名」。 */
function describeTenantMode() {
  return {
    hostMode: HOST_MODE,
    baseDomain: BASE_DOMAIN || null,
    entry: HOST_MODE ? (BASE_DOMAIN ? `host:*.${BASE_DOMAIN}` : 'host:any-domain') : 'header-only'
  }
}

/**
 * 解析请求里的租户并把 tenantId 写进 ALS 上下文。
 * 未注册 / 已停用的租户返回 404/403，直接拒绝——绝不静默落到默认库。
 * 静默落默认是最危险的：用户输入错了租户名，却看到默认租户的数据，
 * 还以为是自己那份，问题极难排查。
 */
function resolveTenant(req, res, next) {
  const headerId = req.headers['x-tenant-id']
  let id = null
  let source = null

  if (headerId !== undefined) {
    id = String(headerId).trim().toLowerCase()
    source = 'header'
    // header 显式传空 = 明确要默认租户（前端可用来「取消租户」）
    if (id === '') id = tenant.DEFAULT_TENANT
  } else if (HOST_MODE) {
    const hostId = tenantFromHost(req.headers.host)
    if (hostId) { id = hostId; source = 'host' }
  }

  // 任何来源都没解析到 → 默认租户 → 原有行为
  if (!id) id = tenant.DEFAULT_TENANT

  if (id !== tenant.DEFAULT_TENANT) {
    if (!tenant.TENANT_ID_RE.test(id)) {
      return res.status(400).json({ error: `非法租户标识：${id}` })
    }
    const record = tenant.getTenant(id)
    if (!record) return res.status(404).json({ error: `租户不存在：${id}` })
    if (record.status !== 'active') return res.status(403).json({ error: `租户已停用：${id}` })
  }

  runtime.setContext({ tenantId: id })
  req.tenantId = id
  req.tenantSource = source
  next()
}

/** 给日志/响应头用的当前租户（默认租户返回 'default'） */
function currentTenantId(req) {
  return req?.tenantId || tenant.DEFAULT_TENANT
}

module.exports = { resolveTenant, tenantFromHost, currentTenantId, describeTenantMode, HOST_MODE, BASE_DOMAIN }
