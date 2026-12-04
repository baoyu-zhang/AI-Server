'use strict'

const crypto = require('node:crypto')
const { AiClientError } = require('../core/errors.cjs')
const { verifySignature, parseSignedJson } = require('../core/signature.cjs')

function signTicket(payload, secret) {
  if (!secret) throw new AiClientError('签票需要 secret', { code: 'MISSING_SECRET' })
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  const mac = crypto.createHmac('sha256', secret).update(body).digest('base64url')
  return `${body}.${mac}`
}

function buildTicket(options = {}) {
  const now = Math.floor(Date.now() / 1000)
  const ttl = Number(options.ttlSeconds) || 120
  return {
    iss: String(options.iss || 'oa'),
    sub: String(options.sub || ''),
    name: String(options.name || ''),
    iat: Number(options.iat) || now,
    exp: Number(options.exp) || now + ttl,
    jti: String(options.jti || crypto.randomUUID())
  }
}

function createSsoApi(http, config) {
  function ticket(options = {}) {
    const secret = options.secret || config.sso?.secret
    if (!secret) throw new AiClientError('未配置 sso.secret', { code: 'MISSING_SECRET' })
    const payload = buildTicket({ iss: config.sso?.issuer, ...options })
    if (!payload.sub) throw new AiClientError('SSO 票据缺少 sub（员工稳定 uid）', { code: 'MISSING_SUB' })
    return signTicket(payload, secret)
  }

  async function exchange(ticketValue, options = {}) {
    const value = ticketValue || ticket(options)
    return http.request('/api/auth/sso', {
      method: 'POST',
      body: { ticket: value },
      auth: null,
      retry: false
    })
  }

  async function login(sub, name, options = {}) {
    return exchange(ticket({ sub, name, ...options }))
  }

  function logoutTicket(options = {}) {
    return ticket(options)
  }

  async function logout(ticketValue, options = {}) {
    const value = ticketValue || logoutTicket(options)
    return http.request('/api/auth/sso/logout', {
      method: 'POST',
      body: { ticket: value },
      auth: null,
      retry: false
    })
  }

  function verifyLogout(rawBody, signatureHeader, secret = config.sso?.secret) {
    const payload = parseSignedJson(rawBody, signatureHeader, secret)
    if (payload.event !== 'logout') {
      throw new AiClientError('不是 logout 事件', { code: 'INVALID_EVENT' })
    }
    return payload
  }

  return { ticket, exchange, login, logoutTicket, logout, verifyLogout, signTicket, verifySignature }
}

module.exports = { signTicket, buildTicket, createSsoApi }
