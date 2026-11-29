/**
 * routes/compat.js —— OpenAI 兼容端点 /v1/chat/completions
 *
 * 从 index.js 抽出（原 2176~2431 行）。生态里一大半现成工具（curl / openai SDK /
 * LangChain）只会说 OpenAI 协议，把 baseURL 指向本服务就能直接用，
 * 不需要为每个客户端再写一遍 AG-UI 适配。
 *
 * 刻意不挂审批工具：OpenAI 客户端没有 interrupt/确认卡片，模型一旦触发就挂起。
 * 所以兼容端点只能是"能查询、不写库"——写操作走 /agui。
 */
const { randomUUID } = require('node:crypto')
const { prepareChatStream } = require('../chat-core')
const { buildMemoryContext } = require('../memory-context')
const { checkQuota, checkTenantQuota } = require('../quota')
const { recordAudit } = require('../audit')
const { isKnownModel } = require('../models')
const { createTools } = require('../agui-tools')
const { initMcp, getMcpTools } = require('../mcp-client')
const { saveUsage } = require('../usage-store')
const { scheduleAutoExtract } = require('../memory-auto')

function registerCompatRoutes(app, deps) {
  const { compatRateLimit, tenantAllowedModels, requireAuth } = deps

  /**
   * OpenAI 消息 → AI SDK 消息。
   * OpenAI 的 content 可以是字符串，也可以是 [{type:'text',text}] 数组（视觉/多段），
   * 这里只保留文本语义拼成字符串——兼容端点是给纯文本程序用的，图片走 /agui 上传链路。
   * tool / tool_calls 两种消息做最小兼容：tool 结果转成我们的 {role:'tool', toolCallId} 形态，
   * 悬空结果（前面没有对应 assistant.tool_calls）会被 trimMessages 清掉，不会 400。
   *
   * 返回 { messages, systemText } 两份：AI SDK 禁止 messages 里出现 system 角色
   * （"Use the instructions option instead"），system 消息必须单独抽出来走 instructions，
   * 不能留在 messages 里一起传——否则 streamText 直接 InvalidPromptError。
   */
  function openAiToChatMessages(list) {
    // 非数组直接给空：让后续流程按"没有历史"处理，而不是在这里抛异常把请求打成 500
    if (!Array.isArray(list)) return { messages: [], systemText: '' }
    const out = []
    const systemParts = [] // 收集所有 system 消息的正文，最后 join 成一份系统提示
    for (const m of list) {
      let content = m?.content
      // 数组形态：只取 text part 拼接；非 text part（image_url 等）显式丢弃并注释，避免静默变成 [object Object]
      if (Array.isArray(content)) {
        content = content
          .map(part => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')))
          .join('')
      }
      content = String(content ?? '')
      if (m?.role === 'system') {
        // system 不进 messages，攒起来给 prepareChatStream 的 systemPrompt 参数
        if (content) systemParts.push(content)
      } else if (m?.role === 'user' || m?.role === 'assistant') {
        out.push({ role: m.role, content })
      } else if (m?.role === 'tool') {
        // OpenAI 的 tool 结果带 tool_call_id（下划线），我们的是 toolCallId（驼峰）
        out.push({ role: 'tool', content, toolCallId: m.tool_call_id })
      }
      // 其他未知 role（function 等历史遗留）直接忽略：宽容输入，拒绝的代价是整个请求 400
    }
    // 多条 system 按顺序拼成一份，中间空行分隔，语义等同 OpenAI 的多条 system 叠加
    return { messages: out, systemText: systemParts.join('\n\n') }
  }

  app.post('/v1/chat/completions', requireAuth, compatRateLimit, async (req, res) => {
    // ===== 1. 请求解析与校验：尽早失败、失败就说清原因 =====
    const { messages, systemText } = openAiToChatMessages(req.body?.messages)
    if (!messages.length) {
      return res.status(400).json({ error: { message: 'messages 不能为空', type: 'invalid_request_error' } })
    }
    // ===== 每日配额检查（P0）：OpenAI 兼容端点同样受配额约束 =====
    // 错误格式用 OpenAI 风格（type: quota_exceeded），客户端 SDK 能直接解析出 error.message
    const quota = checkQuota(req.user.userId)
    if (!quota.allowed) {
      console.warn('[quota] /v1 拒绝：今日配额已用尽 userId=%s used=%d limit=%d', req.user.userId, quota.used, quota.limit)
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'quota.exceeded',
        target: '/v1/chat/completions', detail: { used: quota.used, limit: quota.limit }
      })
      return res.status(429).json({
        error: {
          message: `今日 Token 配额已用尽（已用 ${quota.used} / 上限 ${quota.limit}）`,
          type: 'quota_exceeded',
          code: 'daily_token_quota_exceeded'
        }
      })
    }

    // ===== 租户级配额（套餐层）：对外端点同样受租户总额约束 =====
    const tQuota = checkTenantQuota()
    if (!tQuota.allowed) {
      console.warn('[quota] /v1 租户拒绝：tenant=%s used=%d limit=%d', req.tenantId, tQuota.used, tQuota.limit)
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'tenant.quota.exceeded',
        target: '/v1/chat/completions', detail: { tenantId: req.tenantId, used: tQuota.used, limit: tQuota.limit }
      })
      return res.status(429).json({
        error: {
          message: `本租户今日 Token 配额已用尽（已用 ${tQuota.used} / 上限 ${tQuota.limit}）`,
          type: 'quota_exceeded',
          code: 'tenant_daily_token_quota_exceeded'
        }
      })
    }
    // model 字段：OpenAI 客户端必传，但传的多半是 gpt-4o 这种我们并没有的名字。
    // 策略是"认识就用、不认识就回落默认"，绝不报错——报错会直接破坏兼容端点的初衷
    // （客户端改个 base_url 就跑不起来）。响应里的 model 始终回真实模型名，便于排查。
    const requestedModel = isKnownModel(req.body?.model) ? req.body.model : undefined
    // 兼容端点同样受租户模型白名单约束。与 /agui 的差异：这里按 OpenAI 习惯返回
    // model 类错误体（客户端 SDK 按字段解析），语义仍是 400 拒绝而不是静默回落——
    // 套餐没开的模型"悄悄换成别的"会让客户账单和预期对不上。
    const tenantAllowed = tenantAllowedModels()
    if (requestedModel && tenantAllowed.length && !tenantAllowed.includes(requestedModel)) {
      return res.status(400).json({
        error: {
          message: `当前套餐未开通模型：${requestedModel}`,
          type: 'invalid_request_error',
          code: 'model_not_allowed'
        }
      })
    }
    // 深度思考：OpenAI 协议没有对应字段，支持两种扩展写法，都取不到就用服务端默认：
    //   x_thinking: true/false          —— 本项目自己的约定，最明确
    //   reasoning_effort: 'none'|'minimal' → 关；low/medium/high → 开（对齐 OpenAI 的语义习惯）
    const effort = typeof req.body?.reasoning_effort === 'string' ? req.body.reasoning_effort.toLowerCase() : ''
    const thinking = typeof req.body?.x_thinking === 'boolean'
      ? req.body.x_thinking
      : (effort ? !['none', 'minimal'].includes(effort) : undefined)
    const stream = req.body?.stream === true
    // 会话 id：OpenAI 协议没有这个概念，这里从扩展字段拿（curl 传 "x-session-id"）。
    // 不传也能跑——附件/工具里用到会话的功能降级为不可用，纯问答完全正常。
    const sessionId = typeof req.body?.x_session_id === 'string' ? req.body.x_session_id.slice(0, 64) : ''
    const chatId = 'chatcmpl-' + randomUUID() // OpenAI 风格的响应 id，流式所有 chunk 共用
    const runId = 'compat-' + randomUUID()    // 用量记账用的 runId，和 /agui 的 run 空间区分开
    const userId = req.user.userId

    // ===== 2. 组装工具集：只给服务端只读工具 =====
    // 刻意不含审批工具（createApprovalTools）：审批交互依赖 AG-UI 的 interrupt/前端确认卡片，
    // OpenAI 客户端没有这套 UI，模型一旦触发就会挂起。写操作走 /agui，兼容端点保持"能查询、不写库"。
    const tools = createTools(sessionId, userId)
    // MCP 工具同样挂到兼容端点：外部客户端（OpenAI SDK）也能用上项目接的工具，
    // 这也是"兼容端点不是阉割版"的体现。初始化失败不影响本端点。
    // skipApproval：需审批的 MCP 工具在这里不挂——OpenAI 客户端没有 interrupt 协议，
    // 模型发出一个没人执行的调用后会直接停住，用户看到的就是"回答到一半没了"。
    await initMcp()
    Object.assign(tools, getMcpTools({
      userId,
      threadId: runId,
      recordAudit: audit => recordAudit({ userId, ip: req.ip, ...audit }),
      skipApproval: true
    }))
    const abortController = new AbortController()
    // 客户端中途断开要立刻停模型调用：否则 token 一直在烧，钱一直花。
    // 坑：不能挂 req.on('close')——Node 16+ 的 IncomingMessage 'close' 在请求体读完
    // 就触发（不是连接断开），会把刚发起的调用秒 abort。正确做法是挂 res 并区分
    // "正常结束"（writableEnded=true）与"客户端提前断开"（=false 才 abort）。
    res.on('close', () => {
      if (!res.writableEnded) abortController.abort()
    })

    // 看门狗清理函数要跨 try/catch/finally 可见，提到外层声明
    let cleanupWatchdog = null
    try {
      // 记忆上下文：核心记忆全量 + 一般记忆按当前问题向量检索（与 /agui 同一套逻辑）
      const memoryContext = await buildMemoryContext(userId, '', messages)
      const prepared = prepareChatStream({
        messages,
        systemPrompt: systemText || undefined, // OpenAI 的 system 消息 → AI SDK 的 instructions
        sessionId,
        userId, // API Key 绑定了 userId：记忆注入与 remember 工具同样生效
        memoryContext, // 预构建的记忆上下文（不传则回落全量注入）
        model: requestedModel, // 认识的 model 才用，不认识的已在上方被丢弃
        thinking, // x_thinking / reasoning_effort 推导出的开关
        tools,
        abortSignal: abortController.signal,
        logTag: 'openai'
      })
      const { result, meta } = prepared
      cleanupWatchdog = prepared.cleanupWatchdog

      // ===== 3a. 流式：按 OpenAI chunk 格式逐段下发 =====
      if (stream) {
        // SSE 三件套头；express.json 不影响响应，这里手工写 SSE 帧
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
        res.setHeader('Cache-Control', 'no-cache') // 代理别缓存流
        res.setHeader('Connection', 'keep-alive')
        res.flushHeaders()
        // OpenAI 流式协议：role 先声明（第一个 chunk，delta.content 为空），之后每个 chunk 带一段正文
        const writeChunk = (delta, finishReason = null) => {
          res.write(`data: ${JSON.stringify({
            id: chatId,
            object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000),
            model: meta.modelId,
            choices: [{ index: 0, delta, finish_reason: finishReason }]
          })}\n\n`)
        }
        writeChunk({ role: 'assistant' }) // 开头先发角色声明
        for await (const delta of result.textStream) {
          if (delta) writeChunk({ content: delta }) // 空串也发会浪费一帧，跳过
        }
        // 用量 chunk（可选，OpenAI 以 stream_options.include_usage 控制请求时才要求）：
        // 无条件多发一帧不违反协议（客户端不读就忽略），但能让支持方直接拿到真实 token 数
        const usage = await result.usage
        if (usage) {
          res.write(`data: ${JSON.stringify({
            id: chatId, object: 'chat.completion.chunk',
            created: Math.floor(Date.now() / 1000), model: meta.modelId,
            choices: [], // usage chunk 按 OpenAI 规范 choices 为空数组
            usage: {
              prompt_tokens: Number(usage.inputTokens) || 0,
              completion_tokens: Number(usage.outputTokens) || 0,
              total_tokens: Number(usage.totalTokens) || 0
            }
          })}\n\n`)
        }
        writeChunk({}, 'stop') // 结尾 chunk：finish_reason 标 stop，客户端才知道生成完了
        res.write('data: [DONE]\n\n') // OpenAI 流式的固定结束帧
        res.end()
      } else {
        // ===== 3b. 非流式：等全量生成完，一次给齐 =====
        const text = await result.text // text 是 Promise，resolve 即全部生成完毕
        const usage = await result.usage
        res.json({
          id: chatId,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: meta.modelId,
          choices: [{
            index: 0,
            message: { role: 'assistant', content: text },
            finish_reason: 'stop'
          }],
          usage: {
            prompt_tokens: Number(usage?.inputTokens) || 0,
            completion_tokens: Number(usage?.outputTokens) || 0,
            total_tokens: Number(usage?.totalTokens) || 0
          }
        })
      }

      // ===== 4. 用量记账：与非流式/流式无关，生成结束都要记（失败只打日志，不影响响应） =====
      const usage = await result.usage.catch(() => null) // 客户端断开时 usage 会 reject，别让它炸到 500
      saveUsage({
        threadId: sessionId || `compat-${userId}`, // 没传会话 id 就记到"兼容端点匿名"桶里，按人聚合仍然准确
        runId,
        userId,
        model: meta.modelId,
        usage,
        steps: await result.steps.then(s => s.length).catch(() => 1)
      })
      // 自动事实抽取：与 /agui 一致，fire-and-forget。
      // /v1 没有自己的会话历史，用本次请求 messages + 最终回答拼一个临时数组。
      if (!res.destroyed && Array.isArray(messages) && messages.length) {
        const replyText = await result.text.catch(() => '')
        if (replyText) {
          scheduleAutoExtract(userId, [...messages, { role: 'assistant', content: replyText }])
        }
      }
    } catch (err) {
      console.error('[openai] 生成失败', err)
      // 已经开始流式后才发现错误没法改状态码，只能按 OpenAI 惯例在流里发一帧错误再收尾
      if (res.headersSent) {
        res.write(`data: ${JSON.stringify({ error: { message: err.message, type: 'server_error' } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      } else {
        res.status(500).json({ error: { message: err.message, type: 'server_error' } })
      }
    } finally {
      // 清理空闲看门狗计时器：正常/超时/报错/客户端断开都要清，避免请求间累积 timer
      if (typeof cleanupWatchdog === 'function') cleanupWatchdog()
    }
  })

}

module.exports = { registerCompatRoutes }
