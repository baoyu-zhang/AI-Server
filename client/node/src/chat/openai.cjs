'use strict'

const { randomUUID } = require('node:crypto')
const { normalizedStream, normalizeOpenAiResponse } = require('../core/events.cjs')

function normalizeMessages(list) {
  if (!Array.isArray(list)) return []
  return list.map((message, index) => {
    const role = String(message.role || 'user')
    let content = message.content
    if (Array.isArray(content)) {
      content = content
        .map(part => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')))
        .join('')
    }
    return { role, content: String(content ?? '') }
  }).filter((message, index) => message.content || message.role === 'tool')
}

async function* chatOpenAi(http, auth, config, options = {}) {
  const stream = options.stream !== false
  const body = {
    model: options.model || config.chat?.model || 'deepseek-chat',
    messages: normalizeMessages(options.messages),
    stream
  }
  const sessionId = options.sessionId || config.chat?.sessionId
  if (sessionId) body.x_session_id = String(sessionId).slice(0, 64)
  if (typeof options.thinking === 'boolean') body.x_thinking = options.thinking
  else if (options.reasoningEffort) body.reasoning_effort = options.reasoningEffort
  if (!body.messages.length) throw new Error('messages 不能为空')

  const requestOptions = {
    method: 'POST',
    body,
    auth,
    signal: options.signal,
    retry: false
  }

  if (!stream) {
    const json = await http.request('/v1/chat/completions', requestOptions)
    yield* normalizeOpenAiResponse(json)
    return
  }

  const resp = await http.stream('/v1/chat/completions', requestOptions)
  yield* normalizedStream(resp, 'openai')
}

module.exports = { chatOpenAi, normalizeMessages }
