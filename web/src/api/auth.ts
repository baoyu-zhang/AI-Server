/**
 * 统一的鉴权与请求封装。
 *
 * 为什么不引 axios / 不做拦截器：项目里只有 5 处 fetch，一个模块 + 手动套 header
 * 比引依赖、配拦截器轻得多。401 统一在这里翻出来，App.vue 据此弹出登录层。
 */
import { ref } from 'vue'
import { tenantHeaders } from './tenant'

const TOKEN_KEY = 'auth_token'
const USER_KEY = 'auth_user'

/**
 * 租户隔离：token 按 origin 存（localStorage 天然按域名隔离），acme.example.com
 * 和 beta.example.com 的 token 互不覆盖。但为防万一（比如同一域名下切换租户），
 * 换租户时清掉旧登录态——否则会拿 A 的 token 去 B 的库查，得到一个莫名其妙的 401。
 */
const TENANT_KEY = 'auth_tenant'
const currentTenant = tenantHeaders()['X-Tenant-Id'] || ''
const cachedTenant = localStorage.getItem(TENANT_KEY) || ''
if (currentTenant !== cachedTenant) {
  localStorage.removeItem(TOKEN_KEY)
  localStorage.removeItem(USER_KEY)
  localStorage.setItem(TENANT_KEY, currentTenant)
}

export interface AuthUser {
  userId: string
  username: string
  role?: 'user' | 'admin' // 可选：旧缓存里可能没有这个字段，缺省按普通用户处理
}

const user = ref<AuthUser | null>(JSON.parse(localStorage.getItem(USER_KEY) || 'null'))
// 初始化时 token 与 user 必须同时有效，只留 user 没 token 视为未登录
const token = ref<string | null>(localStorage.getItem(TOKEN_KEY))
if (!token.value) user.value = null

export const currentUser = user

/**
 * 登录态：App.vue 壳与各个路由页共用的唯一开关。
 * 放在这里而不是壳的局部 ref，是因为登出/401 可能发生在任意路由页（管理页也会调接口），
 * 各处都要能把壳切回登录门。
 */
export const authed = ref(Boolean(token.value && user.value))

export function isLoggedIn(): boolean {
  return Boolean(token.value && user.value)
}

function persist() {
  if (token.value) localStorage.setItem(TOKEN_KEY, token.value)
  else localStorage.removeItem(TOKEN_KEY)
  if (user.value) localStorage.setItem(USER_KEY, JSON.stringify(user.value))
  else localStorage.removeItem(USER_KEY)
}

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  // 租户头必须先于 token 判断：登录/注册时还没有 token，但同样要在正确的库里查用户
  const headers = { ...tenantHeaders(), ...extra }
  if (!token.value) return headers
  return { Authorization: `Bearer ${token.value}`, ...headers }
}

/** 登录成功后写入本地；服务端 401 时由 clearAuth 清空 */
export async function login(username: string, password: string): Promise<void> {
  const res = await fetch('/api/auth/login', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ username, password })
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `登录失败（${res.status}）`)
  token.value = body.token
  user.value = body.user
  authed.value = true
  persist()
}

export async function register(username: string, password: string): Promise<void> {
  const res = await fetch('/api/auth/register', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ username, password })
  })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(body.error || `注册失败（${res.status}）`)
  token.value = body.token
  user.value = body.user
  authed.value = true
  persist()
}

export async function logout(): Promise<void> {
  // 就算请求失败（网络断了）也要把本地清掉，不能让用户"看起来还在登录"
  try {
    await fetch('/api/auth/logout', { method: 'POST', headers: authHeaders() })
  } catch {
    /* 忽略 */
  }
  clearAuth()
}

export function clearAuth(): void {
  token.value = null
  user.value = null
  authed.value = false
  persist()
}

/** 带鉴权与 401 处理的 fetch：onUnauthorized 由 App.vue 注册，用于弹出登录层 */
let onUnauthorized: (() => void) | null = null
export function setUnauthorizedHandler(handler: () => void): void {
  onUnauthorized = handler
}

export async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(url, { ...options, headers: { ...authHeaders(), ...(options.headers as Record<string, string> | undefined) } })
  if (res.status === 401) {
    clearAuth()
    onUnauthorized?.()
    throw new Error('登录已失效，请重新登录')
  }
  return res as unknown as T
}
