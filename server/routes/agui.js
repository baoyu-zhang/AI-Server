/**
 * routes/agui.js —— AG-UI 聊天端点（唯一的聊天入口）
 *
 * 从 index.js 抽出（原 1016~1786 行）。/api/chat 早已删除：同时维护自研 SSE
 * 与 AG-UI 两套协议，每次改裁剪/附件逻辑都要做两遍回归，收益远小于成本。
 *
 * 依赖分两类：
 *   ① 底层模块在本文件顶部 require 一次（原来散落在入口各处、health 里还重复内联）；
 *   ② 入口级状态（限流器、租户模型白名单）由 deps 注入，避免反向 require 入口成环。
 */
const { EventEncoder } = require('@ag-ui/encoder')
const { randomUUID } = require('node:crypto')
const { log } = require('../logger')
const { collectImageFileIds, aguiToChatMessages, toolOutputText } = require('../agui-protocol')
const {
  createTools, createApprovalTools, createFrontendTools,
  needsApproval, approvalMessage, findToolCall, executeApprovalTool,
  INTERRUPT_PREFIX
} = require('../agui-tools')
const { buildPlan, advancePlan, settlePlan } = require('../plan-core')
const { prepareChatStream, MAX_CONTEXT_TOKENS } = require('../chat-core')
const { buildMemoryContext } = require('../memory-context')
const { hydrateSessionImages, getSessionImages } = require('../session-files')
const { initMcp, getMcpTools } = require('../mcp-client')
const { checkQuota, checkTenantQuota } = require('../quota')
const { recordAudit } = require('../audit')
const { saveRun } = require('../threads-store')
const { saveUsage } = require('../usage-store')
const { scheduleAutoExtract } = require('../memory-auto')
const { bus } = require('../event-bus')
const { isKnownModel, listModels } = require('../models')
const { getScenario } = require('../scenario-registry')
const { claimSession } = require('../session-ownership')
const db = require('../db')

const eventEncoder = new EventEncoder()

/**
 * 解析记忆归属用户：客户系统（服务端集成）可为「终端用户」指定独立的记忆空间。
 * 安全边界（三重校验，纯逻辑抽在 memory-identity.js，有独立单测）：
 *  ① 只有 role=admin 的调用方可以指定（普通用户传了也忽略，防止越权读写他人记忆）；
 *  ② 目标用户必须真实存在于 users 表（user_memory 有外键约束，否则写入直接失败）；
 *  ③ 不合法时一律回落到调用方自己的 userId，不让非法值污染注入链路。
 */
const { resolveMemoryUserId: resolveMemoryUserIdBase } = require('../memory-identity')
function resolveMemoryUserId(req, callerUserId) {
  return resolveMemoryUserIdBase({
    role: req.user?.role,
    requested: req.body?.forwardedProps?.memoryUserId,
    callerUserId,
    findUserById: id => db.prepare('SELECT id FROM users WHERE id = ?').get(id)
  })
}

function registerAguiRoutes(app, deps) {
  const { aguiRateLimit, tenantAllowedModels } = deps

  app.post('/agui', aguiRateLimit, async (req, res) => {
    const input = req.body || {}
    const aguiMessages = Array.isArray(input.messages) ? input.messages : null
    if (!aguiMessages || !aguiMessages.length) {
      return res.status(400).json({ error: '缺少 messages' })
    }

    // ===== 每日配额检查（P0）：run 开始前拦截，超限明确拒绝而不是流中途掐断 =====
    // 放在 400 校验之后：参数错误的请求不该消耗配额判断（也不算"今天用了"）
    const quota = checkQuota(req.user.userId)
    if (!quota.allowed) {
      console.warn('[quota] /agui 拒绝：今日配额已用尽 userId=%s used=%d limit=%d', req.user.userId, quota.used, quota.limit)
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'quota.exceeded',
        target: '/agui', detail: { used: quota.used, limit: quota.limit }
      })
      return res.status(429).json({
        error: `今日 Token 配额已用尽（已用 ${quota.used} / 上限 ${quota.limit}），明日 0 点自动恢复；如需调整请联系管理员`,
        quota: { usedToday: quota.used, dailyLimit: quota.limit }
      })
    }

    // ===== 租户级配额（套餐层）：整个租户共享一个每日总额 =====
    // 用户配额通过后再查租户总额；默认租户无限额时该检查是零开销直接放行。
    const tQuota = checkTenantQuota()
    if (!tQuota.allowed) {
      console.warn('[quota] /agui 租户拒绝：tenant=%s used=%d limit=%d', req.tenantId, tQuota.used, tQuota.limit)
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'tenant.quota.exceeded',
        target: '/agui', detail: { tenantId: req.tenantId, used: tQuota.used, limit: tQuota.limit }
      })
      return res.status(429).json({
        error: `本租户今日 Token 配额已用尽（已用 ${tQuota.used} / 上限 ${tQuota.limit}），明日 0 点自动恢复；如需提升限额请联系服务商`,
        quota: { usedToday: tQuota.used, dailyLimit: tQuota.limit, scope: 'tenant' }
      })
    }

    const threadId = input.threadId || randomUUID()
    const runId = input.runId || randomUUID()
    // 前端可以把 sessionId 放在 forwardedProps 里，用于会话附件检索
    const sessionId = input.forwardedProps?.sessionId || input.state?.sessionId || threadId
    // ===== 模型选择（P1：用户可切换模型 + 深度思考开关）=====
    // 取值的优先级：顶层字段 > forwardedProps（AG-UI 通用扩展位）。两种都支持是因为
    // AG-UI 没有"模型"这个标准字段，放顶层是我们自己的约定，放 forwardedProps 更贴近协议习惯。
    const rawModel = typeof input.model === 'string'
      ? input.model
      : (typeof input.forwardedProps?.model === 'string' ? input.forwardedProps.model : '')
    const rawThinking = typeof input.thinking === 'boolean' ? input.thinking : input.forwardedProps?.thinking
    // 显式传了注册表之外的模型名 → 直接 400。这是自家前端，拼错要立刻暴露：
    // 静默回落会让人以为"切了模型"，实际一直在用默认模型，是最难查的一类问题。
    // 对比 /v1：那边是对外兼容端点，客户端传 gpt-4 也得能跑，所以选择静默回落。
    if (rawModel && !isKnownModel(rawModel)) {
      return res.status(400).json({
        error: `未知模型：${rawModel}`,
        available: tenantAllowedModels().length ? tenantAllowedModels() : listModels().map(m => m.id)
      })
    }
    // 租户模型白名单：套餐只开放部分模型时，绕过前端直接打接口也拿不到——
    // 白名单校验必须落在这里（服务端入口）而不是只靠前端下拉过滤。
    // /agui 报 400 并把 available 限定在白名单内，租户用户能看到"我能用哪些"。
    const allowed = tenantAllowedModels()
    if (rawModel && allowed.length && !allowed.includes(rawModel)) {
      return res.status(400).json({
        error: `当前套餐未开通模型：${rawModel}`,
        available: allowed
      })
    }
    const requestedModel = rawModel || undefined // 空字符串按"没指定"处理
    // 只有布尔值才算有效开关：前端传 "false" 字符串时不要瞎猜，交给默认逻辑
    const thinking = typeof rawThinking === 'boolean' ? rawThinking : undefined
    // requireAuth 已在中间件层保证 req.user 存在，这里非空断言是给读代码的人看的
    const userId = req.user.userId
    // 记忆可归属到客户系统的终端用户（admin 显式指定且目标存在），会话/附件/用量仍归调用方本人
    const memoryUserId = resolveMemoryUserId(req, userId)
    // 会话附件必须归属当前用户：B 用户不能借 A 的 sessionId 读 A 的附件
    if (!claimSession(sessionId, userId)) {
      return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
    }
    const priorState = input.state && typeof input.state === 'object' ? input.state : {}
    const priorSources = Array.isArray(priorState.sources) ? priorState.sources : []
    // 服务端自己跟踪共享状态的最终值：与下发出去的事件严格同步（快照替换、增量应用），
    // run 结束后随消息快照一起落库。恢复历史会话时原样还给客户端，
    // 引用来源等跨轮信息不再因为换设备/清缓存而丢（此前客户端丢了就只能从空 state 重来）
    let finalState = { ...priorState, phase: 'running', sources: [...priorSources] }
    // 应用 STATE_DELTA 用到的 JSON-Patch 子集：add /sources/-（追加来源）与 replace /<key>（改 phase）
    // 只实现本服务实际下发的两种 op，协议里其余 op 一出现就忽略——宁可少存也不存错
    const applyStateOps = (state, ops) => {
      for (const op of ops || []) {
        if (!op || typeof op.path !== 'string') continue
        if (op.op === 'add' && op.path === '/sources/-' && op.value !== undefined) {
          state.sources = [...(Array.isArray(state.sources) ? state.sources : []), op.value]
        } else if (op.op === 'replace' && op.path.startsWith('/') && op.path.length > 1) {
          state[op.path.slice(1)] = op.value
        }
      }
      return state
    }

    res.setHeader('Content-Type', eventEncoder.getContentType())
    res.setHeader('Cache-Control', 'no-cache, no-transform') // 禁止压缩/缓冲，保证逐帧下发
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no') // 关掉 Nginx 缓冲
    res.flushHeaders?.()

    let finished = false
    let closed = false
    let textOpen = false
    let reasoningOpen = false
    let assistantTextStarted = false
    let currentAssistantId = null
    let currentReasoningId = null
    let activeStep = null
    let stepIndex = 0
    let toolMessageSeq = 0
    let hasError = false
    // 本轮出现的审批类工具调用：不在流内执行，收尾时转成 interrupt
    const pendingApprovals = []
    // toolCallId → 工具名。tool-result 事件只带 id，而计划推进需要拿名字与 step.tool 比对，
    // 所以在 tool-call 时先记下来，比事后反查消息历史省事也更可靠
    const toolCallNames = new Map()
    // 会话落库：正文与工具结果是服务端产出的，客户端历史里没有，必须自己收集。
    // 按"真实发生顺序"记成本轮消息数组，而不是事后再拼：
    // 一轮里可能有多段正文（工具调用前后的两段），合并成一条会出现
    // "1 + 90 = 91，1 + 90 = 91" 这种重复正文，工具结果也会跑到所有正文后面
    const runMessages = []
    let currentTextMsg = null // 正在续写的 assistant 文本消息（落库对象）

    const abortController = new AbortController()
    const send = (event) => {
      if (closed || res.writableEnded) return
      res.write(eventEncoder.encode({ timestamp: Date.now(), ...event }))
    }

    // res 的 close 在正常结束和客户端断开时都会触发，用 finished 区分
    res.on('close', () => {
      if (finished) return
      closed = true
      abortController.abort()
      console.log('[agui] 客户端断开，runId=%s', runId)
    })

    const ensureAssistant = () => {
      if (!currentAssistantId) currentAssistantId = `msg_asst_${randomUUID()}`
      return currentAssistantId
    }

    const closeReasoning = () => {
      if (!reasoningOpen) return
      send({ type: 'REASONING_MESSAGE_END', messageId: currentReasoningId })
      send({ type: 'REASONING_END', messageId: currentReasoningId })
      reasoningOpen = false
    }

    const openReasoning = () => {
      if (reasoningOpen) return
      closeText()
      currentReasoningId = `msg_reason_${randomUUID()}`
      send({ type: 'REASONING_START', messageId: currentReasoningId })
      send({ type: 'REASONING_MESSAGE_START', messageId: currentReasoningId, role: 'reasoning' })
      reasoningOpen = true
    }

    // 正文采用标准三连：TEXT_MESSAGE_START（openText 发）→ TEXT_MESSAGE_CONTENT（每片 delta）
    // → TEXT_MESSAGE_END（这里发）。不用官方简写 TEXT_MESSAGE_CHUNK 的原因：
    // CHUNK 依赖客户端做展开，而"CHUNK + 显式 END"会让官方 transformChunks 产出两个
    // TEXT_MESSAGE_END（实测），严格实现会当成重复收尾；三连是任何 AG-UI 客户端都直接支持的基础形态，
    // 不需要客户端额外实现展开逻辑，协议层不再绑定具体前端库。
    const closeText = () => {
      if (!textOpen) return
      if (currentAssistantId) send({ type: 'TEXT_MESSAGE_END', messageId: currentAssistantId })
      textOpen = false
    }

    // 返回 true 表示新开了一段文本流，false 表示续上已有 assistant
    const openText = () => {
      closeReasoning()
      if (textOpen) return false
      // 判断"续上已有 assistant"还是"新开 assistant"：
      //   续上：同一条 assistant 被 finish-step 中断后模型继续说（模型分多段输出同一段内容），
      //         此时 currentAssistantId / currentTextMsg 都还在，续上避免被拆成两条独立气泡
      //   新开：首次输出，或 tool-result/tool-error 后（那两处已经清了 assistantTextStarted / currentAssistantId）
      if (assistantTextStarted && currentAssistantId && currentTextMsg) {
        textOpen = true
        return false
      }
      // 新开：确保有 assistant id，发 TEXT_MESSAGE_START，落库一条新 assistant 消息
      // 注释保留（原始意图）：工具前后各一段时分开是对的，恢复历史时不会串。
      //          同一工具调用的多段输出合并成一条也是对的，否则用户看到重复气泡。
      if (assistantTextStarted) {
        currentAssistantId = null
        assistantTextStarted = false
      }
      ensureAssistant()
      textOpen = true
      assistantTextStarted = true
      // 标准三连的第一发：先声明"一条 assistant 消息开始了"，客户端据此建气泡、挂 loading。
      // 显式发 START 的好处是语义自足 —— 客户端不需要靠"收到第一片正文"去反推消息边界。
      send({ type: 'TEXT_MESSAGE_START', messageId: currentAssistantId, role: 'assistant' })
      currentTextMsg = { id: currentAssistantId, role: 'assistant', content: '' }
      runMessages.push(currentTextMsg)
      return true
    }

    // 用量记录在 finally 里做（正常/中断/出错都要记），而 result 要到 try 内才有值，
    // 所以提前声明；try 内赋值，finally 里据此 await usage
    let chatStream = null
    // ---- 线上观测指标：每次 run 一条 ----
    const startAt = Date.now()
    let firstTokenMs = null
    let firstTokenMarked = false
    let toolCalls = 0
    let toolSuccess = 0
    let toolFailure = 0
    try {
      // ===== resume：把用户对 interrupt 的决定写回历史，模型才能接着生成 =====
      const resumeEntries = Array.isArray(input.resume) ? input.resume : []
      const resumeOutputs = []
      for (const entry of resumeEntries) {
        const interruptId = typeof entry?.interruptId === 'string' ? entry.interruptId : ''
        if (!interruptId.startsWith(INTERRUPT_PREFIX)) continue
        const toolCallId = interruptId.slice(INTERRUPT_PREFIX.length)
        if (!toolCallId) continue
        // 客户端可能重放请求，已有结果的调用不重复执行
        const hasResult = aguiMessages.some(message => message?.role === 'tool' && message.toolCallId === toolCallId)
        if (hasResult) continue
        const call = findToolCall(aguiMessages, toolCallId)
        if (!call) continue
        const approved = entry.status === 'resolved' && entry.payload?.approved !== false
        // executeApprovalTool 现在是 async（改状态要写 JSON 文件），必须 await，
        // 否则下面写回历史的 content 会是一个 Promise，序列化出来是 {}
        let output
        if (approved) {
          output = await executeApprovalTool(call.name, call.input, sessionId, userId, { ip: req.ip })
        } else {
          // 拒绝也要留痕：审计要能回答"用户看过并拒绝了哪次删除"
          // MCP 工具没有 fileName/candidateId 这类字段，就用工具名当 target、参数进 detail，
          // 否则外部工具的拒绝记录会变成一条查不到对象的空审计。
          const isMcp = call.name.startsWith('mcp__')
          // 审计 target 要能指到具体那个业务对象。
          // 业务字段名随场景变（招聘 candidateId、合同 contractId、订单 orderId），
          // 写死一个就等于把某个行业焊进底座——别的场景的审计会指不到对象。
          const scenarioBizFields = getScenario().bizFields || []
          const bizTarget = scenarioBizFields
            .map(field => call.input?.[field])
            .find(v => v !== undefined && v !== null && v !== '')
          recordAudit({
            userId,
            ip: req.ip,
            action: `tool.${call.name}.rejected`,
            target: String(call.input?.fileName || bizTarget || (isMcp ? call.name : '')),
            detail: { approved: false, ...(isMcp ? { args: call.input } : {}) }
          })
          output = '用户拒绝了该操作，未执行'
        }
        // 结果写回历史：快照、模型上下文、前端卡片都靠这条消息对齐
        const messageId = `msg_tool_${++toolMessageSeq}`
        aguiMessages.push({ id: messageId, role: 'tool', content: output, toolCallId })
        resumeOutputs.push({ messageId, toolCallId, content: output })
        console.log('[agui] resume 处理中断 %s，approved=%s', interruptId, approved)
      }

      // remember/forget 写入归属终端用户（与注入同源），其它工具仍用调用方身份
      const serverTools = createTools(sessionId, memoryUserId, {
        // 模型声明计划时立刻下发：整数组 replace，理由见 buildPlan 上方注释
        onPlan: ({ goal, steps }) => {
          // 上一轮的计划不能残留：用户换了个任务时，旧步骤留在界面上会让人以为并行跑了两件事
          const plan = buildPlan(goal, steps)
          finalState.plan = plan
          send({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan', value: plan }] })
        },
        // 工具执行中的阶段播报：天气查询最长可到 7 秒（两次 3.5 秒尝试），
        // 期间一个事件都不发的话，前端只剩"执行中"圆点在转，体感就是卡死
        onToolProgress: ({ toolCallId, message }) => {
          send({ type: 'CUSTOM', name: 'tool_progress', value: { toolCallId, message } })
        },
        // 生图旁路：工具把图片落盘换成本地签名 URL 后推过来，这里发 CUSTOM 事件给前端。
        // 为什么不走工具结果：工具结果只回填给模型当文本、前端显示成卡片，用户看不到图；
        // 走 CUSTOM 才能把 image part 写进当前 AI 消息的 content，由 PartRenderer 渲染。
        onImagePart: ({ url, alt, fileId }) => {
          send({ type: 'CUSTOM', name: 'image_part', value: { url, alt, fileId } })
        }
      })
      const approvalTools = createApprovalTools()
      const frontendTools = createFrontendTools(input.tools, { ...serverTools, ...approvalTools })
      // MCP 工具（外部 server 暴露的）：等初始化完成再取，避免首个请求拿到空集合。
      // 初始化自身不抛错，所以这里不需要 try/catch——没配 MCP 时返回空对象，行为与之前完全一致。
      await initMcp()
      const mcpTools = getMcpTools({
        userId,
        threadId,
        recordAudit: audit => recordAudit({ userId, ip: req.ip, ...audit })
      })
      const tools = { ...serverTools, ...approvalTools, ...frontendTools, ...mcpTools }
      const mcpToolNames = Object.keys(mcpTools)
      if (mcpToolNames.length) console.log('[agui] MCP 工具：%s', mcpToolNames.join(', '))
      const frontendToolNames = Object.keys(frontendTools)
      if (frontendToolNames.length) console.log('[agui] 前端工具：%s', frontendToolNames.join(', '))
      // 会话图片回填：内存会话重启即空，但历史消息里带着 fileId。
      // 缺了这一步，刷新/重启后追问"这张图里是什么"时视觉模型收不到图。
      // 按 sessionId 回填（会话归属已在附件上传时 claim 过），不信任客户端传的 userId。
      //
      // ⚠️ 这一步必须排在"历史还原"之前：还原时要按 fileId 就地取 base64 拼 file part，
      // 顺序反了，服务重启后的第一个请求取不到图——而且是静默跳过，用户只觉得"模型看不见图"。
      const restoredImages = hydrateSessionImages(sessionId, collectImageFileIds(aguiMessages))
      if (restoredImages) console.log('[agui] 已从图片仓库回填 %d 张图片到会话 %s', restoredImages, sessionId)
      // fileId -> 图片，供还原历史时"哪条消息传的图就挂回哪条"
      const imageByFileId = new Map(getSessionImages(sessionId).map(image => [image.fileId, image]))
      // AG-UI 结构化历史还原成 AI SDK 消息，再交给 chat-core 统一处理
      const chatMessages = aguiToChatMessages(aguiMessages, fileId => imageByFileId.get(fileId))
      // 记忆上下文：核心记忆全量注入 + 一般记忆按当前问题向量检索。
      // 这里必须 await —— 检索要跑 embedding 模型。chat-core 保持同步是为了不破坏流式，
      // 所以异步部分放在路由层做完再传进去。
      const memoryContext = await buildMemoryContext(memoryUserId, '', chatMessages)
      if (memoryContext.stats.total) {
        console.log('[agui] 记忆注入：核心 %d 条 + 检索 %d 条（共 %d 条%s）',
          memoryContext.stats.core, memoryContext.stats.retrieved, memoryContext.stats.total,
          memoryContext.stats.degraded ? '，检索降级' : '')
      }
      // 裁剪上下文 + 注入附件清单 + 挂载图片 + 选模型
      // 同一个对象赋给 chatStream：finally 里要拿它 await usage 记账
      const { result, meta } = chatStream = prepareChatStream({
        messages: chatMessages,
        sessionId,
        userId, // 会话/工具/记账归属调用方本人
        memoryUserId, // 记忆注入与 remember/forget 写入归属终端用户（chat-core 透传给工具层）
        memoryContext, // 预构建的记忆上下文（不传则回落全量注入）
        model: requestedModel, // 用户选的模型（未传则由 thinking 决定）
        thinking, // 深度思考开关
        tools,
        abortSignal: abortController.signal, // 客户端断开时中止模型流
        logTag: 'agui'
      })
      const { isTrimmed, droppedCount } = meta
      console.log('[agui] threadId=%s runId=%s 消息=%d 裁剪后=%d 图片=%d 模型=%s', threadId, runId, meta.inputCount, meta.inputCount - droppedCount, meta.imageCount, meta.modelId)

      send({ type: 'RUN_STARTED', threadId, runId })
      // 记忆可观测：把本轮注入结果回传客户，界面可显示「本轮引用 N 条记忆」。
      // 不带正文，避免把用户隐私事实顺着 SSE 推给不该看的中间层；客户端可按 id 调管理 API 查看。
      if (memoryContext.stats.total) {
        send({
          type: 'CUSTOM',
          name: 'memory_context',
          value: { injectedIds: memoryContext.injectedIds, stats: memoryContext.stats }
        })
      }
      // 不再下发 MESSAGES_SNAPSHOT：服务端无状态，历史以客户端 RunAgentInput.messages 为准。
      // 该事件语义是“整段消息列表替换”，只在服务端真的改写历史（如会话存储/压缩）时才发。
      // 起跑快照：同一个对象既下发也留给 finalState，两边从第一帧起就一致
      const runningSnapshot = { ...priorState, phase: 'running', sources: [...priorSources] }
      finalState = runningSnapshot
      send({ type: 'STATE_SNAPSHOT', snapshot: runningSnapshot })
      // 续跑开始：先把用户确认后的工具结果回传，前端据此把待确认卡片标记为完成
      for (const item of resumeOutputs) {
        send({
          type: 'TOOL_CALL_RESULT',
          messageId: item.messageId,
          toolCallId: item.toolCallId,
          role: 'tool',
          content: item.content
        })
      }
      if (isTrimmed) {
        send({
          type: 'CUSTOM',
          name: 'trim_notice',
          value: { content: '对话过长，已精简早期上下文', droppedMessages: droppedCount, maxTokenLimit: MAX_CONTEXT_TOKENS }
        })
      }
      // 模型被自动切换时如实告知（目前唯一场景：用户选了纯文本模型却上传了图片）。
      // 不告诉用户的话，他会以为回答质量变化是模型问题，实际是"你选的模型看不见图"。
      if (meta.modelNotice) {
        send({ type: 'CUSTOM', name: 'model_notice', value: { content: meta.modelNotice, modelId: meta.modelId } })
      }

      for await (const part of result.fullStream) {
        if (closed) break

        if (part.type === 'start-step') {
          stepIndex++
          activeStep = `step-${stepIndex}`
          send({ type: 'STEP_STARTED', stepName: activeStep })
        } else if (part.type === 'finish-step') {
          // 一步结束：先给本段正文补 TEXT_MESSAGE_END（标准三连的第三发），再报步骤结束。
          // 顺序不能反 —— 客户端收到 STEP_FINISHED 时不应该还有"未结束的正文消息"。
          closeText()
          if (activeStep) {
            send({ type: 'STEP_FINISHED', stepName: activeStep })
            activeStep = null
          }
        } else if (part.type === 'reasoning-delta') {
          if (!part.text) continue
          openReasoning()
          send({ type: 'REASONING_MESSAGE_CONTENT', messageId: currentReasoningId, delta: part.text })
        } else if (part.type === 'text-delta') {
          if (!part.text) continue
          // 首 token 计时：第一次收到非空正文片段时记耗时，后续 text-delta 不再重复
          if (!firstTokenMarked) {
            firstTokenMarked = true
            firstTokenMs = Date.now() - startAt
          }
          openText() // 首片会发 TEXT_MESSAGE_START，之后是续写
          if (currentTextMsg) currentTextMsg.content += part.text // 落库：追加到本段正文
          // 标准三连的第二发：CONTENT 每片都必须带 messageId（协议要求每条正文能归属到具体消息）
          send({ type: 'TEXT_MESSAGE_CONTENT', messageId: currentAssistantId, delta: part.text })
        } else if (part.type === 'tool-call') {
          toolCalls++ // 观测：工具调用次数
          // 工具调用挂到当前 assistant 消息上，先结束文本流
          const parentMessageId = ensureAssistant()
          closeText()
          closeReasoning()
          // 落库：toolCalls 必须挂在对应 assistant 消息上，恢复历史时前端靠它配对工具结果
          // 优先挂到刚结束的那段正文；模型直接调工具（没说话）时补一条空正文消息
          const carrier = currentTextMsg
            ?? [...runMessages].reverse().find(m => m.role === 'assistant')
          const toolCall = {
            id: part.toolCallId,
            type: 'function',
            function: { name: part.toolName, arguments: JSON.stringify(part.input ?? {}) }
          }
          if (carrier) {
            ; (carrier.toolCalls ||= []).push(toolCall)
          } else {
            currentTextMsg = { id: parentMessageId, role: 'assistant', content: '', toolCalls: [toolCall] }
            runMessages.push(currentTextMsg)
          }
          // 审批类工具没有 execute，本轮不会产生 tool-result，先记下来留到收尾转成 interrupt
          // 连 toolName 一起记：收尾时既要用它生成确认文案，也要写进 metadata 供前端区分卡片类型
          if (needsApproval(part.toolName)) {
            pendingApprovals.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input })
          }
          // 记住 id→名字：tool-result 里只有 id，而推进计划要拿名字跟 step.tool 对
          toolCallNames.set(part.toolCallId, part.toolName)
          send({
            type: 'TOOL_CALL_START',
            toolCallId: part.toolCallId,
            toolCallName: part.toolName,
            parentMessageId
          })
          // AG-UI 的 args 是 JSON 字符串增量；这里一次性给出完整入参
          send({ type: 'TOOL_CALL_ARGS', toolCallId: part.toolCallId, delta: JSON.stringify(part.input ?? {}) })
          send({ type: 'TOOL_CALL_END', toolCallId: part.toolCallId })
        } else if (part.type === 'tool-result') {
          toolSuccess++ // 观测：工具成功次数
          const resultText = toolOutputText(part.output)
          // 落库与 SSE 事件共用同一个 messageId：恢复出来的历史和当场看到的一致
          const toolMessageId = `msg_tool_${++toolMessageSeq}`
          // 落库：工具结果按发生位置插进本轮消息流（前端恢复时按 toolCallId 配对）
          runMessages.push({
            id: toolMessageId,
            role: 'tool',
            content: resultText,
            toolCallId: part.toolCallId
          })
          send({
            type: 'TOOL_CALL_RESULT',
            messageId: toolMessageId,
            toolCallId: part.toolCallId,
            role: 'tool',
            content: resultText
          })
          // 检索工具的 sources 走共享状态，前端可直接渲染引用来源
          const sources = Array.isArray(part.output?.sources) ? part.output.sources : []
          if (sources.length) {
            const ops = sources.map(source => ({ op: 'add', path: '/sources/-', value: source }))
            applyStateOps(finalState, ops) // 与下发同步：跟踪的 state 也要长出这些来源
            send({ type: 'STATE_DELTA', delta: ops })
          }
          // 计划推进：这一步要用的工具执行完了，当前步骤标 done，并启动下一步。
          // 必须排除 planSteps 自己（它也走 tool-result），否则"声明完计划"就等于"做完第一步"。
          // 也不是所有工具都推进：advancePlan 内部会比对 step.tool，旁支工具（如 renderChart）不会顶流程。
          const finishedTool = toolCallNames.get(part.toolCallId) || ''
          if (finishedTool && finishedTool !== 'planSteps') {
            const nextPlan = advancePlan(finalState.plan, finishedTool)
            if (nextPlan) {
              finalState.plan = nextPlan
              send({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan', value: nextPlan }] })
            }
          }
          // 工具结果之后，模型下一段文本属于新的 assistant 消息
          currentAssistantId = null
          assistantTextStarted = false
          currentTextMsg = null // 下一段正文/下一个工具调用另起一条，别续到工具前那条上
        } else if (part.type === 'tool-error') {
          toolFailure++ // 观测：工具失败次数
          const errorMessage = part.error instanceof Error ? part.error.message : String(part.error)
          const toolMessageId = `msg_tool_${++toolMessageSeq}`
          // 失败结果同样落库：否则恢复历史后工具步骤卡片只有入参没有结果
          runMessages.push({
            id: toolMessageId,
            role: 'tool',
            content: `工具执行失败：${errorMessage}`,
            toolCallId: part.toolCallId
          })
          send({
            type: 'TOOL_CALL_RESULT',
            messageId: toolMessageId,
            toolCallId: part.toolCallId,
            role: 'tool',
            content: `工具执行失败：${errorMessage}`
          })
          // 结果事件无法区分成功/失败，额外发一条自定义事件让前端把步骤标记为失败
          send({
            type: 'CUSTOM',
            name: 'tool_error',
            value: { toolCallId: part.toolCallId, message: errorMessage }
          })
          // 计划里对应的那一步标 failed：用户需要知道"卡在哪一步"，而不是看到进度条原地打转
          const failedTool = toolCallNames.get(part.toolCallId) || ''
          if (failedTool && failedTool !== 'planSteps') {
            const failedPlan = advancePlan(finalState.plan, failedTool, true)
            if (failedPlan) {
              finalState.plan = failedPlan
              send({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan', value: failedPlan }] })
            }
          }
          currentAssistantId = null
          assistantTextStarted = false
          currentTextMsg = null
        } else if (part.type === 'error') {
          console.error('[agui] 流式错误', part.error)
          hasError = true
          // 出错前先把还开着的文本/思考流收口，客户端才不会留下"永远生成中"的气泡
          closeText()
          closeReasoning()
          send({
            type: 'RUN_ERROR',
            message: part.error instanceof Error ? part.error.message : String(part.error),
            code: 'STREAM_ERROR'
          })
          abortController.abort()
          break
        } else if (part.type === 'abort') {
          console.log('[agui] 模型流已中止：', part.reason)
          closeText()
          closeReasoning()
        }
      }

      if (!closed && !hasError) {
        closeText()
        closeReasoning()
        if (activeStep) {
          send({ type: 'STEP_FINISHED', stepName: activeStep })
          activeStep = null
        }
        if (pendingApprovals.length) {
          // 有工具调用等用户确认：以 interrupt 结束本次 run，客户端 resume 时再继续
          const interruptOps = [{ op: 'replace', path: '/phase', value: 'interrupted' }]
          applyStateOps(finalState, interruptOps)
          send({ type: 'STATE_DELTA', delta: interruptOps })
          const interrupts = pendingApprovals.map(item => ({
            id: `${INTERRUPT_PREFIX}${item.toolCallId}`,
            reason: 'approval',
            message: approvalMessage(item),
            toolCallId: item.toolCallId,
            responseSchema: {
              type: 'object',
              properties: { approved: { type: 'boolean', description: '是否允许执行该操作' } },
              required: ['approved']
            },
            metadata: { toolName: item.toolName, input: item.input }
          }))
          send({
            type: 'RUN_FINISHED',
            threadId,
            runId,
            outcome: { type: 'interrupt', interrupts }
          })
          // Webhook：有人要等审批了——通知外部系统（如推送到群机器人提醒用户去网页确认）。
          // 通过事件总线广播领域事件，投递细节由订阅方（webhook-store）自己处理：
          // 主链路不 require 任何通知模块，emit 是同步且异常隔离的，不会拖慢响应收尾
          bus.emit('approval.pending', { userId, payload: { threadId, runId, interrupts } })
        } else {
          // 收尾：模型说完了，但计划里可能还有没轮到的步骤。
          // hasText 决定"纯写作步骤"算不算做完——判据是本轮有没有产出非空正文。
          const hasText = runMessages.some(
            msg => msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()
          )
          const settledPlan = settlePlan(finalState.plan, hasText)
          const doneOps = [{ op: 'replace', path: '/phase', value: 'done' }]
          if (settledPlan) {
            finalState.plan = settledPlan
            // 顺序有意义：先下发 plan 再下发 phase，前端看到 phase=done 时计划已经是最终态
            doneOps.unshift({ op: 'replace', path: '/plan', value: settledPlan })
          }
          applyStateOps(finalState, doneOps)
          send({ type: 'STATE_DELTA', delta: doneOps })
          send({ type: 'RUN_FINISHED', threadId, runId })
        }
      }
    } catch (err) {
      // 空闲看门狗超时：给用户一个明确错误，而不是静默结束的空回复
      if (chatStream?.didTimeout?.()) {
        console.warn('[agui] 模型响应空闲超时，runId=%s', runId)
        send({ type: 'RUN_ERROR', message: '模型长时间未响应，已自动中止，请重试', code: 'MODEL_TIMEOUT' })
      } else if (closed || err?.name === 'AbortError') {
        console.log('[agui] 请求已中断，runId=%s', runId)
      } else {
        console.error('[agui] 处理失败', err)
        send({ type: 'RUN_ERROR', message: err?.message || '服务异常', code: 'INTERNAL_ERROR' })
      }
    } finally {
      finished = true
      // 清理模型空闲看门狗的计时器（超时则已触发，未超时则取消）。
      // 放在 finally 最前面：无论正常结束、工具中断、异常还是客户端断开都要清，
      // 否则每个请求残留一个 timer，长时间运行会累积。
      if (chatStream?.cleanupWatchdog) chatStream.cleanupWatchdog()
      // 会话落库放 finally：正常结束、interrupt、出错、客户端断开都要留痕——
      // 尤其审批中断时，快照里必须已经包含那条带 toolCalls 的 assistant 消息，resume 才有依据可循
      try {
        // 输入历史 + 本轮新增消息。runMessages 已按发生顺序保存了每段正文、
        // 带 toolCalls 的 assistant 和工具结果，这里只做拼接，不再二次加工
        const snapshot = [...(aguiMessages || []), ...runMessages]
        // state 一并落库：恢复会话时接口把它还给前端，跨轮信息不丢
        saveRun({ threadId, runId, userId, messages: snapshot, state: finalState })
        // 自动事实抽取：fire-and-forget，不阻塞响应。
        // 只在本轮正常结束时触发；interrupt/AbortError 的轮次信息不完整，不做抽取。
        if (!hasError && !closed && snapshot.length) {
          scheduleAutoExtract(memoryUserId, snapshot)
        }
      } catch (err) {
        log.error('[threads] 会话落库失败', { threadId, runId, err: err.message })
      }
      // 用量记账：await result.usage 拿模型服务端回报的真实 token（不是本地估算）。
      // 中断时 usage 会 resolve 成部分用量——账单不会因为客户端断开就少收，照记。
      // 失败只记日志：记账挂了不能影响对话主流程
      if (chatStream) {
        try {
          const usage = await chatStream.result.usage
          saveUsage({
            threadId, runId, userId,
            model: chatStream.meta.modelId,
            usage,
            steps: chatStream.result.steps?.length,
            // ---- 线上观测指标：db v8 新增列 ----
            firstTokenMs,
            totalMs: Date.now() - startAt,
            toolCalls,
            toolSuccess,
            toolFailure,
            runSuccess: (!hasError && !closed) ? 1 : 0
          })
          // Webhook：run 结束（正常/审批挂起/中断都算）——给外部系统对账、记录用。
          // 走事件总线广播（见 approval.pending 处的说明），payload 字段与投递方约定不变
          bus.emit('run.finished', {
            userId,
            payload: {
              threadId,
              runId,
              phase: finalState?.phase || 'done',   // done / interrupted：接收方可据此区分要不要提醒审批
              model: chatStream.meta.modelId,
              inputTokens: usage?.inputTokens || 0, // 真实 token，口径与 /api/usage 一致
              outputTokens: usage?.outputTokens || 0
            }
          })
        } catch (err) {
          log.error('[usage] 用量记录失败', { threadId, runId, err: err?.message })
        }
      }
      if (!res.writableEnded) res.end()
    }
  })

}

module.exports = { registerAguiRoutes }
