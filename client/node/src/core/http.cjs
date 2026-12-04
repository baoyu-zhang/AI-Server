'use strict'

const { randomUUID } = require('node:crypto')
const { AiClientError, normalizeHttpError } = require('./errors.cjs')

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new AiClientError('请求已取消', { code: 'ABORTED' }))
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(new AiClientError('请求已取消', { code: 'ABORTED' }))
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

async function authHeader(auth) {
  if (!auth) return null
  if (typeof auth === 'string') return `Bearer ${auth}`
  if (typeof auth === 'function') return await auth()
  if (typeof auth.getHeader === 'function') return await auth.getHeader()
  if (typeof auth.token === 'function') {
    const token = await auth.token()
    return token ? `Bearer ${token}` : null
  }
  if (auth.token) return `Bearer ${auth.token}`
  return null
}

class HttpClient {
  constructor(options = {}) {
    this.baseUrl = String(options.baseUrl || 'http://127.0.0.1:3000').replace(/\/$/, '')
    this.tenantId = options.tenantId || ''
    this.timeoutMs = Number(options.timeoutMs) || 60000
    this.maxRetries = Number(options.maxRetries) || 0
    this.fetchImpl = options.fetchImpl || globalThis.fetch
    if (typeof this.fetchImpl !== 'function') {
      throw new AiClientError('当前 Node 版本没有内置 fetch，请传入 fetchImpl', { code: 'NO_FETCH' })
    }
  }

  _url(path) {
    if (/^https?:\/\//i.test(path)) return path
    return this.baseUrl + (path.startsWith('/') ? path : '/' + path)
  }

  async _headers(extra = {}, auth, body) {
    const headers = { 'X-Request-Id': randomUUID(), ...extra }
    const bearer = await authHeader(auth)
    if (bearer) headers.Authorization = bearer
    if (this.tenantId) headers['X-Tenant-Id'] = this.tenantId
    const isForm = body && typeof FormData !== 'undefined' && body instanceof FormData
    if (body !== undefined && !isForm && !headers['Content-Type']) headers['Content-Type'] = 'application/json'
    return headers
  }

  async _fetch(path, options, withBody) {
    const { method = 'GET', headers = {}, body, auth, signal, retry } = options
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new AiClientError('请求超时', { code: 'TIMEOUT' })), this.timeoutMs)
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    const init = {
      method,
      headers: await this._headers(headers, auth, withBody ? body : undefined),
      signal: controller.signal
    }
    if (withBody && body !== undefined) {
      const isForm = body && typeof FormData !== 'undefined' && body instanceof FormData
      init.body = typeof body === 'string' || isForm ? body : JSON.stringify(body)
    }
    try {
      return await this.fetchImpl(this._url(path), init)
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) {
        throw new AiClientError(err?.message || '请求已取消', { code: 'ABORTED' })
      }
      throw new AiClientError(`网络请求失败：${err?.message || err}`, { code: 'NETWORK_ERROR', details: err?.message })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
    }
  }

  async request(path, options = {}) {
    const method = options.method || 'GET'
    const canRetry = options.retry ?? (method === 'GET' || method === 'HEAD')
    let lastError
    for (let attempt = 0; attempt <= (canRetry ? this.maxRetries : 0); attempt += 1) {
      const resp = await this._fetch(path, options, true)
      if (resp.ok) return parseBody(resp)
      const payload = await safeJson(resp)
      const error = normalizeHttpError(resp.status, payload)
      if (canRetry && error.retryable && attempt < this.maxRetries) {
        const retryAfter = Number(resp.headers?.get?.('retry-after'))
        const wait = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : 200 * (2 ** attempt)
        lastError = error
        await sleep(wait, options.signal)
        continue
      }
      throw error
    }
    throw lastError || new AiClientError('请求失败', { code: 'UNKNOWN' })
  }

  async stream(path, options = {}) {
    const resp = await this._fetch(path, options, true)
    if (!resp.ok) {
      const payload = await safeJson(resp)
      throw normalizeHttpError(resp.status, payload)
    }
    if (!resp.body) throw new AiClientError('服务端没有返回流', { code: 'NO_STREAM' })
    return resp
  }
}

async function safeJson(resp) {
  try {
    return await resp.json()
  } catch {
    try {
      const text = await resp.text()
      try { return JSON.parse(text) } catch { return { message: text } }
    } catch {
      return null
    }
  }
}

async function parseBody(resp) {
  const contentType = String(resp.headers?.get?.('content-type') || '')
  if (contentType.includes('json')) {
    const json = await resp.json()
    return json
  }
  const text = await resp.text()
  try { return JSON.parse(text) } catch { return text }
}

module.exports = { HttpClient, authHeader }
