'use strict'

const { AiClientError } = require('../core/errors.cjs')
const { signTicket, buildTicket } = require('../sso/ticket.cjs')

function resolveAuth(auth = {}, http) {
  const mode = auth.mode || (auth.apiKey ? 'apiKey' : auth.sessionToken ? 'session' : auth.ticket ? 'ssoTicket' : 'none')

  if (mode === 'apiKey' || mode === 'session') {
    const token = auth.credential || auth.apiKey || auth.sessionToken ||
      (mode === 'apiKey' ? process.env.AI_SERVER_API_KEY : process.env.AI_SERVER_SESSION_TOKEN)
    if (!token) throw new AiClientError(`${mode} 模式缺少凭证`, { code: 'MISSING_CREDENTIAL' })
    return {
      mode,
      getHeader: () => `Bearer ${token}`,
      token: () => token,
      refresh: async () => token
    }
  }

  if (mode === 'ssoTicket') {
    let cached = auth.ticket || null
    let expiresAt = 0
    async function ensureTicket() {
      if (cached && Date.now() < expiresAt) return cached
      const secret = auth.secret || process.env.AI_SSO_SECRET
      if (!secret) throw new AiClientError('ssoTicket 模式需要 secret', { code: 'MISSING_SECRET' })
      const payload = buildTicket({
        iss: auth.issuer || 'oa',
        sub: auth.sub,
        name: auth.name,
        ttlSeconds: auth.ttlSeconds || 120
      })
      if (!payload.sub) throw new AiClientError('ssoTicket 模式缺少 sub', { code: 'MISSING_SUB' })
      cached = signTicket(payload, secret)
      expiresAt = Date.now() + Math.max(10, payload.exp - payload.iat - 10) * 1000
      return cached
    }
    return {
      mode,
      getHeader: async () => {
        const ticket = await ensureTicket()
        const result = await http.request('/api/auth/sso', {
          method: 'POST',
          body: { ticket },
          auth: null,
          retry: false
        })
        return `Bearer ${result.token}`
      },
      refresh: async () => {
        cached = null
        expiresAt = 0
        return ensureTicket()
      },
      token: async () => ensureTicket()
    }
  }

  return { mode: 'none', getHeader: () => null, token: () => null, refresh: async () => null }
}

module.exports = { resolveAuth }
