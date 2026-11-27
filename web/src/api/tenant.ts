/**
 * tenant.ts —— 前端子域名租户识别
 *
 * 思路：租户从访问域名里读，不做登录页下拉框。用户访问 acme.example.com，
 * 就自动进 Acme 的库；访问 example.com（无子域名）→ 默认租户，界面和以前一模一样。
 *
 * 为什么前端也要解析一遍、不直接靠后端从 Host 读？
 * 本地开发走 Vite 代理，changeOrigin:true 会把 Host 改写成 127.0.0.1:3000，
 * 后端看不到子域名。所以前端自己从 location.hostname 解析，通过 X-Tenant-Id
 * 请求头显式带上——header 不受代理改写影响，本地和生产行为一致。
 *
 * 零回归保证：解析不到（localhost / 127.0.0.1 / 裸域名 / 保留字）→ 返回 null，
 * authHeaders 不注入头 → 后端落默认租户 → 老用户完全无感。
 */

// 与后端 tenant-resolve.js 的 RESERVED_HOSTS 保持一致
const RESERVED_HOSTS = new Set(['www', 'api', 'app', 'admin', 'localhost', 'test', 'static'])

// 与后端 tenant.js 的 TENANT_ID_RE 保持一致：小写字母/数字开头，2-48 位
const TENANT_ID_RE = /^[a-z0-9][a-z0-9-]{1,47}$/

/**
 * 本地开发用的特殊域名后缀：这些域名的第一段当租户。
 * acme.localhost      → acme（Chrome/Safari 直接解析到 127.0.0.1，无需改 hosts）
 * acme.localtest.me   → acme（公共 DNS 泛解析到 127.0.0.1，需联网）
 * 生产环境用真实域名（acme.yourdomain.com），走通用逻辑，不需要列在这里。
 */
const LOCAL_DEV_SUFFIXES = ['localhost', 'localtest.me', 'lvh.me', 'nip.io']

/** 从 hostname 解析租户 ID，解析不到返回 null（= 默认租户） */
export function tenantFromHostname(hostname: string = window.location.hostname): string | null {
  const host = String(hostname).toLowerCase().replace(/\.$/, '')
  // IP 地址不能当域名解析：127.0.0.1 会被切成 ['127','0','0','1']，
  // 第一段 '127' 恰好合法 → 误解析成租户 127 → 直接 404。
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return null
  const parts = host.split('.')
  if (parts.length < 2) return null // 单段主机名（localhost）→ 默认

  const sub = parts[0]
  if (!sub || RESERVED_HOSTS.has(sub)) return null
  if (!TENANT_ID_RE.test(sub)) return null

  // 生产通用规则：至少三段（acme.example.com）
  if (parts.length >= 3) return sub

  // 本地开发两段：acme.localhost / acme.lvh.me（nip.io 是三段，上面已覆盖）
  const rest = parts.slice(1).join('.')
  if (LOCAL_DEV_SUFFIXES.includes(rest)) return sub

  return null
}

/** 当前租户 ID（null = 默认租户） */
export function currentTenantId(): string | null {
  return tenantFromHostname()
}

/** 注入请求头的辅助：无子域名时返回空对象，不污染默认租户的请求 */
export function tenantHeaders(): Record<string, string> {
  const id = currentTenantId()
  return id ? { 'X-Tenant-Id': id } : {}
}
