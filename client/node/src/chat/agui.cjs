'use strict'

const { randomUUID } = require('node:crypto')
const { normalizedStream } = require('../core/events.cjs')
const { normalizeMessages } = require('./openai.cjs')

function toAguiMessages(list) {
  return normalizeMessages(list).map((message, index) => ({
    id: message.id || `msg-${index + 1}-${randomUUID().slice(0, 8)}`,
    role: message.role,
    content: message.content
  }))
}

async function* chatAgui(http, auth, config, options = {}) {
  const threadId = options.threadId || config.chat?.threadId || `thread-${randomUUID()}`
  const runId = options.runId || `run-${randomUUID()}`
  const sessionId = options.sessionId || config.chat?.sessionId || threadId
  const forwardedProps = { sessionId }
  if (options.model || config.chat?.model) forwardedProps.model = options.model || config.chat.model
  if (typeof options.thinking === 'boolean') forwardedProps.thinking = options.thinking
  // 终端用户记忆隔离：admin 鉴权时服务端才认这个字段
  if (options.memoryUserId) forwardedProps.memoryUserId = String(options.memoryUserId)

  const body = {
    threadId,
    runId,
    messages: toAguiMessages(options.messages),
    forwardedProps,
    state: { sessionId }
  }
  if (Array.isArray(options.resume) && options.resume.length) body.resume = options.resume
  if (options.state && typeof options.state === 'object') body.state = { ...body.state, ...options.state }
  if (!body.messages.length) throw new Error('messages 不能为空')

  const resp = await http.stream('/agui', {
    method: 'POST',
    body,
    auth,
    signal: options.signal,
    retry: false
  })
  yield* normalizedStream(resp, 'agui')
}

module.exports = { chatAgui, toAguiMessages }
