'use strict'

const { HttpClient } = require('./core/http.cjs')
const { AiClientError } = require('./core/errors.cjs')
const { resolveAuth } = require('./auth/index.cjs')
const { chatOpenAi } = require('./chat/openai.cjs')
const { chatAgui } = require('./chat/agui.cjs')
const { createWebhookApi } = require('./webhook/handler.cjs')
const { createSsoApi } = require('./sso/ticket.cjs')
const { createMcpApi } = require('./mcp/config.cjs')
const { createMemoryApi } = require('./memory/index.cjs')

function createAiClient(config = {}) {
  const http = new HttpClient(config)
  const auth = resolveAuth(config.auth || {}, http)
  const sso = createSsoApi(http, config)
  const webhook = createWebhookApi(http, { ...config, auth })
  const mcp = createMcpApi(http, config)
  const memory = createMemoryApi(http, config, auth)

  async function* chat(options = {}) {
    const callAuth = options.auth ? resolveAuth(options.auth, http) : auth
    const transport = options.transport || config.chat?.transport || 'openai'
    if (transport === 'agui') {
      yield* chatAgui(http, callAuth, config, options)
      return
    }
    if (transport !== 'openai') {
      throw new AiClientError(`未知 transport：${transport}`, { code: 'BAD_TRANSPORT' })
    }
    yield* chatOpenAi(http, callAuth, config, options)
  }

  async function chatText(options = {}) {
    let text = ''
    for await (const event of chat(options)) {
      if (event.type === 'text') text += event.delta
      if (event.type === 'error') throw new AiClientError(event.message, { code: event.code })
    }
    return text
  }

  async function health() {
    return http.request('/api/health', { auth: null, retry: false })
  }

  async function me() {
    return http.request('/api/auth/me', { auth, retry: false })
  }

  async function models() {
    return http.request('/api/models', { auth, retry: false })
  }

  /** 用量与配额自查：后端 /api/usage 接受 API Key（requireAuth 两种凭证都放行），返回 detail/summary/quota/tenantQuota */
  async function usage(options = {}) {
    const limit = Number(options.limit)
    const query = Number.isInteger(limit) && limit > 0 ? `?limit=${limit}` : ''
    return http.request(`/api/usage${query}`, { auth: options.auth || auth, retry: false })
  }

  async function uploadDocs(files, options = {}) {
    if (typeof FormData === 'undefined') {
      throw new AiClientError('上传文档需要 Node 18+ 的内置 FormData', { code: 'NO_FORMDATA' })
    }
    const form = new FormData()
    for (const file of files) {
      const blob = file.blob || new Blob([file.content], { type: file.type || 'application/octet-stream' })
      form.append('files', blob, file.filename || 'document.txt')
    }
    if (options.sessionId) form.append('sessionId', String(options.sessionId))
    return http.request('/api/upload-docs', {
      method: 'POST',
      body: form,
      auth: options.auth || auth,
      retry: false
    })
  }

  return {
    config,
    http,
    auth,
    chat,
    chatText,
    health,
    me,
    models,
    usage,
    uploadDocs,
    sso,
    webhook,
    mcp,
    memory,
    createApiKey: async (name, options = {}) => http.request('/api/keys', {
      method: 'POST',
      auth: options.auth || auth,
      retry: false,
      body: { name }
    }),
    listApiKeys: async (options = {}) => http.request('/api/keys', { auth: options.auth || auth, retry: false })
  }
}

module.exports = { createAiClient }
