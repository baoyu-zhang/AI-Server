'use strict'

class AiClientError extends Error {
  constructor(message, options = {}) {
    super(message)
    this.name = 'AiClientError'
    this.status = options.status ?? null
    this.code = options.code ?? null
    this.type = options.type ?? null
    this.retryable = Boolean(options.retryable)
    this.details = options.details ?? null
  }
}

function normalizeHttpError(status, payload) {
  const err = payload && typeof payload === 'object' ? payload : {}
  const inner = err.error && typeof err.error === 'object' ? err.error : {}
  const message = inner.message || err.message || err.error || `HTTP ${status}`
  let code = inner.code || err.code || null
  if (!code && status === 401) code = 'UNAUTHORIZED'
  if (!code && status === 403) code = 'FORBIDDEN'
  if (!code && status === 429) code = 'RATE_LIMITED'
  if (!code && status >= 500) code = 'SERVER_ERROR'
  return new AiClientError(String(message), {
    status,
    code: String(code),
    type: inner.type || err.type || null,
    retryable: status === 429 || status >= 500,
    details: payload
  })
}

module.exports = { AiClientError, normalizeHttpError }
