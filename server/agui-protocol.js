/**
 * server/agui-protocol.js —— AG-UI 消息 ↔ AI SDK 消息的转换（纯函数）
 *
 * 从 index.js 抽出。这里没有任何 IO、不碰 req/res，输入输出都是普通对象，
 * 所以可以单独写单测（test-agui-protocol.mjs），不必为了测一段转换逻辑去起服务。
 *
 * 消费方：/agui 端点负责还原历史与工具结果；agui-tools.js 的审批层负责解析入参。
 * 两边共用同一个 parseToolArguments，避免"拦截时按一种格式解析、恢复时按另一种"的漂移。
 */

/** 把 AG-UI 消息内容（string 或 content parts）拍平成纯文本 */
function aguiMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part
        return part?.type === 'text' ? part.text || '' : ''
      })
      .join('')
  }
  return ''
}

/** AG-UI 的 toolCalls.function.arguments 是 JSON 字符串 */
function parseToolArguments(raw) {
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

/**
 * 从 AG-UI 历史里挖出"图片附件"的 fileId
 *
 * 为什么用递归遍历而不是按固定结构取：attachment 内容块的形状随协议版本变过
 * （TDesign 的 data 数组 / AG-UI 的 parts / metadata 嵌套），写死路径会在
 * 任何一处改动后静默失效——而失效表现是"图片突然看不见了"，很难联想到历史解析。
 * 这里只认语义标记（kind === 'image' + fileId 字符串），结构变了也照样找得到。
 */
function collectImageFileIds(messages) {
  const ids = new Set()
  const walk = (node, depth) => {
    if (!node || depth > 8) return // 深度上限：防止异常输入导致栈过深
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    if (node.kind === 'image' && typeof node.fileId === 'string') ids.add(node.fileId)
    for (const value of Object.values(node)) walk(value, depth + 1)
  }
  walk(messages, 0)
  return [...ids]
}

/**
 * AG-UI messages -> AI SDK messages（P2）。
 * 直接消费 AG-UI 的结构化历史：assistant 的 toolCalls 还原成 tool-call part，
 * role='tool' 的结果还原成 tool-result part，模型因此能看到上一轮的工具调用与结果。
 *
 * @param {Array} messages AG-UI 历史（客户端传入）
 * @param {(fileId: string) => {mimeType: string, base64: string}|undefined} [resolveImage]
 *        按 fileId 取图片。传了才会把图片还原成 file part，不传则退化成"只还原文本"。
 */
function aguiToChatMessages(messages, resolveImage) {
  const chatMessages = []
  // toolCallId -> toolName：AG-UI 的 tool 消息只有 toolCallId，AI SDK 的结果 part 需要 toolName
  const toolNames = new Map()
  // 已经挂过的图片：同一张图在历史里出现两次（恢复会话会重建 attachment 块）时只挂一次，
  // 否则同一张图被付费算两遍，模型还会把两个 file part 当成两张不同的图
  const attachedImageIds = new Set()

  for (const message of messages || []) {
    if (!message) continue

    if (message.role === 'assistant') {
      const content = []
      const text = aguiMessageText(message)
      if (text.trim()) content.push({ type: 'text', text })
      for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
        const name = call?.function?.name
        if (!call?.id || !name) continue
        toolNames.set(call.id, name)
        content.push({
          type: 'tool-call',
          toolCallId: call.id,
          toolName: name,
          input: parseToolArguments(call.function.arguments)
        })
      }
      if (content.length) chatMessages.push({ role: 'assistant', content })
      continue
    }

    if (message.role === 'tool') {
      const toolName = toolNames.get(message.toolCallId)
      // 找不到对应的 tool-call（如被裁剪掉）就丢弃，否则模型会收到悬空的结果
      if (!toolName) continue
      const text = aguiMessageText(message)
      chatMessages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: message.toolCallId,
          toolName,
          output: text.startsWith('工具执行失败：')
            ? { type: 'error-text', value: text }
            : { type: 'text', value: text }
        }]
      })
      continue
    }

    if (message.role === 'user') {
      const text = aguiMessageText(message)
      // 图片挂回"它上传时的那条消息"，而不是每轮都挂到最后一句。
      //
      // 旧做法（会话图片池 → 全量挂到最后一条 user）的后果：
      //   ① 用户很久以前传过一张图，之后每一句提问都变成"这条消息带图"，
      //      模型于是每轮都要先声明"图和当前问题无关，我没参考它"；
      //   ② hasImages 恒为真，模型被永久钉在视觉模型上，推理质量按视觉模型跑；
      //   ③ 挂的位置是"当前这句话"，语义上就不对——图从来不属于这句话。
      // 挂回原位后：追问"这张图里是什么"照样看得见（图还在它那条消息上），
      // 但与图无关的新提问干净了，不会被池子里的旧图污染。
      const parts = []
      if (text.trim()) parts.push({ type: 'text', text })
      for (const fileId of collectImageFileIds([message])) {
        if (attachedImageIds.has(fileId)) continue
        const image = resolveImage?.(fileId)
        // 取不到就静默跳过：图片有 30 天清理（image-store.pruneImages），
        // 历史里留着 fileId 但磁盘已清的情况真实存在。宁可少一张图，
        // 也不能让整轮请求因为拿不到 base64 而失败。
        if (!image) continue
        attachedImageIds.add(fileId)
        parts.push({
          type: 'file',
          mediaType: image.mimeType,
          data: { type: 'data', data: image.base64 } // AI SDK v7 用 file part 承载图片（image part 已废弃）
        })
      }
      if (parts.length === 1 && parts[0].type === 'text') {
        // 纯文本仍保持字符串形态，与改动前逐字节一致：少一层解析，日志也更好读
        chatMessages.push({ role: 'user', content: text })
      } else if (parts.length) {
        chatMessages.push({ role: 'user', content: parts })
      }
    }
  }

  return chatMessages
}

/** 工具返回值转成 TOOL_CALL_RESULT 需要的字符串 */
function toolOutputText(output) {
  if (typeof output === 'string') return output
  if (output && typeof output.text === 'string') return output.text
  try {
    return JSON.stringify(output)
  } catch {
    return String(output)
  }
}

module.exports = {
  aguiMessageText,
  parseToolArguments,
  collectImageFileIds,
  aguiToChatMessages,
  toolOutputText
}
