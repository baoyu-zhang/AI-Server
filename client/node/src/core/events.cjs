'use strict'

const { AiClientError } = require('./errors.cjs')

function splitFrame(buffer) {
  const index = buffer.indexOf('\n\n')
  if (index < 0) return null
  return { frame: buffer.slice(0, index), rest: buffer.slice(index + 2) }
}

function parseFrame(frame) {
  const dataLines = []
  for (const line of frame.split('\n')) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  if (!dataLines.length) return null
  const data = dataLines.join('\n')
  if (data === '[DONE]') return { done: true }
  try {
    return { value: JSON.parse(data) }
  } catch {
    return { value: { type: 'RAW', content: data } }
  }
}

async function* parseSse(resp) {
  const reader = resp.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let finished = false
  try {
    while (!finished) {
      const { value, done } = await reader.read()
      if (done) { finished = true; break }
      buffer = (buffer + decoder.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      let split
      while ((split = splitFrame(buffer))) {
        buffer = split.rest
        const parsed = parseFrame(split.frame)
        if (!parsed) continue
        if (parsed.done) { finished = true; break }
        yield parsed.value
      }
    }
    if (!finished && buffer.trim()) {
      const parsed = parseFrame(buffer)
      if (parsed && !parsed.done) yield parsed.value
    }
  } finally {
    reader.releaseLock?.()
  }
}

function normalizeOpenAiChunk(chunk) {
  const out = []
  if (!chunk || typeof chunk !== 'object') return out
  if (chunk.error) {
    out.push({ type: 'error', code: String(chunk.error.code || 'OPENAI_STREAM_ERROR'), message: String(chunk.error.message || chunk.error) })
    return out
  }
  const usage = chunk.usage
  if (usage && (!Array.isArray(chunk.choices) || chunk.choices.length === 0)) {
    out.push({
      type: 'usage',
      inputTokens: Number(usage.prompt_tokens) || 0,
      outputTokens: Number(usage.completion_tokens) || 0,
      totalTokens: Number(usage.total_tokens) || 0
    })
  }
  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null
  if (choice) {
    const delta = choice.delta || {}
    if (typeof delta.content === 'string' && delta.content) out.push({ type: 'text', delta: delta.content })
    if (choice.finish_reason) {
      out.push({ type: 'done', id: chunk.id, model: chunk.model, finishReason: choice.finish_reason })
    }
  }
  return out
}

function normalizeOpenAiResponse(json) {
  const choice = Array.isArray(json?.choices) ? json.choices[0] : null
  const usage = json?.usage || {}
  return [
    { type: 'text', delta: String(choice?.message?.content || '') },
    {
      type: 'usage',
      inputTokens: Number(usage.prompt_tokens) || 0,
      outputTokens: Number(usage.completion_tokens) || 0,
      totalTokens: Number(usage.total_tokens) || 0
    },
    { type: 'done', id: json?.id, model: json?.model, finishReason: choice?.finish_reason || 'stop' }
  ]
}

function createAguiNormalizer() {
  const tools = new Map()
  return function normalizeAguiEvent(msg) {
    const out = []
    if (!msg || typeof msg !== 'object') return out
    const type = String(msg.type || '')
    if (type === 'TEXT_MESSAGE_CONTENT' && msg.delta) {
      out.push({ type: 'text', delta: String(msg.delta) })
    } else if (type === 'TOOL_CALL_START') {
      tools.set(msg.toolCallId, { name: msg.toolName || msg.name || '', argsText: '' })
      out.push({ type: 'tool', phase: 'start', toolCallId: msg.toolCallId, name: msg.toolName || '', args: {} })
    } else if (type === 'TOOL_CALL_ARGS') {
      const state = tools.get(msg.toolCallId) || { name: '', argsText: '' }
      state.argsText += String(msg.delta || '')
      tools.set(msg.toolCallId, state)
    } else if (type === 'TOOL_CALL_END') {
      const state = tools.get(msg.toolCallId) || { name: '', argsText: '' }
      let args = {}
      try { args = state.argsText ? JSON.parse(state.argsText) : {} } catch { args = { raw: state.argsText } }
      out.push({ type: 'tool', phase: 'end', toolCallId: msg.toolCallId, name: state.name, args })
    } else if (type === 'TOOL_CALL_RESULT') {
      out.push({ type: 'tool', phase: 'result', toolCallId: msg.toolCallId, result: msg.content })
    } else if (type === 'STATE_DELTA' && Array.isArray(msg.delta)) {
      for (const op of msg.delta) {
        if (op.path === '/sources/-') out.push({ type: 'sources', items: Array.isArray(op.value) ? op.value : [op.value] })
      }
    } else if (type === 'CUSTOM') {
      // 记忆注入回执归一为统一事件；其余 CUSTOM 保持 notice 兼容
      if (msg.name === 'memory_context') {
        out.push({
          type: 'memory',
          action: 'inject',
          injectedIds: Array.isArray(msg.value?.injectedIds) ? msg.value.injectedIds : [],
          stats: msg.value?.stats || {}
        })
      } else if (msg.name === 'memory_change') {
        out.push({ type: 'memory', action: msg.value?.action || 'change', items: msg.value?.items || [] })
      } else {
        out.push({ type: 'notice', name: msg.name, value: msg.value })
      }
    } else if (type === 'RUN_ERROR') {
      out.push({ type: 'error', code: String(msg.code || 'INTERNAL_ERROR'), message: String(msg.message || '服务异常') })
    } else if (type === 'RUN_FINISHED') {
      const outcome = msg.outcome || {}
      if (outcome.type === 'interrupt' && Array.isArray(outcome.interrupts)) {
        for (const interrupt of outcome.interrupts) {
          out.push({
            type: 'approval',
            id: interrupt.id,
            message: interrupt.message,
            toolName: interrupt.metadata?.toolName || '',
            args: interrupt.metadata?.input || {}
          })
        }
      }
      out.push({ type: 'done', threadId: msg.threadId, runId: msg.runId, outcome })
    }
    return out
  }
}

async function* normalizedStream(resp, protocol) {
  const normalize = protocol === 'agui'
    ? createAguiNormalizer()
    : chunk => normalizeOpenAiChunk(chunk)
  for await (const frame of parseSse(resp)) {
    const events = normalize(frame)
    for (const event of events) yield event
  }
}

module.exports = {
  parseSse,
  normalizeOpenAiChunk,
  normalizeOpenAiResponse,
  createAguiNormalizer,
  normalizedStream
}
