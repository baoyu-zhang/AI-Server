/**
 * chat-core.js —— 聊天主链路（/agui 的实现主体）
 *
 * 职责：把前端消息变成一次模型调用
 *   裁剪上下文 → 注入附件清单 → 挂载图片 → 选模型 → streamText(带工具、步数上限)
 * 协议（AG-UI 事件编码、SSE 帧）全部留在 index.js 的 /agui 适配层，这里不出现任何协议相关代码。
 * 这样拆的收益：以后换协议（或加第二个入口）时，这段逻辑不用动。
 *
 * ===== 模块契约（读这个文件只需要记住四条）=====
 * 1. 输入：AI SDK 格式的 messages + 可选 sessionId + 工具集合
 * 2. 输出：{ result, meta }，result 是"还没开始消费"的流式结果对象
 * 3. 不修改入参：裁剪用 structuredClone，挂图片用浅拷贝新建对象
 * 4. 不关心谁在调用：不认识 SSE、不认识 AG-UI 事件，只认识 messages
 */
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '.env') }) // 单独 require 本模块时（如写单测）也能读到 .env
const { streamText, stepCountIs, wrapLanguageModel } = require('ai') // 流式生成 + 工具步数上限 + 模型中间件（降级用）
const modelProvider = require('./model-provider') // 模型接入点唯一出口：内网网关（DEEPSEEK_BASE_URL）在这里生效
const { getEncoding } = require('js-tiktoken') // BPE 分词器，用于近似统计 token
const { getSessionFiles, getSessionImages } = require('./session-files') // 会话级临时附件
const { listMemories } = require('./memory-store') // 跨会话长期记忆（按用户维度）
const { resolveModel, DEFAULT_MODEL, MODEL_REASONING, MODEL_FAST, MODEL_VISION } = require('./models') // 模型注册表与选模型规则
const { SAFETY_INSTRUCTIONS } = require('./prompt-guard') // Prompt 注入防护：资料≠指令的常驻边界
const { createFallbackMiddleware } = require('./model-fallback') // 建流失败时换模型重试一次
const tenant = require('./tenant') // 租户上下文与自带 Key（BYOK）：客户端按租户 Key 走

// 语言约束：思考过程与最终回答都用中文。
// 2026-12-02 实录：用户用中文问「1+4=」，deepseek-reasoner 的思考过程却是英文
// （"Simple calculation: 1+4=5. Could use calculator but trivial..."），前端折叠面板
// 展开就是一坨英文，对外观感差。system 是每轮常驻的最高优先级约束，
// 排在安全边界之后、调用方 systemPrompt 之前——避免被自定义 system 覆盖。
// 诚实边界：reasoning 是模型内部生成，指令能显著改善但不保证 100%，模型偶尔仍会出英文；
// 已存历史消息里的英文思考不会被追溯翻译，只对新对话生效。
const LANGUAGE_INSTRUCTION = `【语言要求】
- 用户用中文提问时，内部思考过程和最终回答都必须用中文，不要出现英文句子。
- 技术术语、命令、代码、产品名和数字保留原文，不要硬译。
- 用户用英文提问时才用英文思考和回答。`

// ===== 1. 可调参数：全部支持环境变量覆盖，避免硬编码 =====
// 单独抽出来的意义：改模型 / 改预算不用碰逻辑代码，出问题也能用环境变量快速回滚。
// 模型 id 的定义搬到了 models.js（前端下拉、用量统计、这里三处共用一份），
// 本文件只负责"按规则挑一个"——挑的规则也在 models.js 的 resolveModel 里，读那一处即可。
const MAX_AGENT_STEPS = Number(process.env.MAX_AGENT_STEPS) || 5 // 单轮最多连续工具调用步数
// 默认 6000（≈4000 个汉字）：低于这个量，带简历 RAG 的正常对话（实测单轮就能到 4000+ token）
// 会触发裁剪，把开头的对话切掉，模型会「一本正经地否认自己说过的话」（2026-11-30 实锤：
// 1+1 在会话第 1 轮被裁掉，模型后 4 轮坚称「从没做过任何计算」，且把责任推给「没调用过工具」）。
// 曾经的默认 1000 是历史遗留的保守值，dev .env 覆盖成 6000 后开发环境没暴露；
// 离线包 .env.example 当年没带这个变量 → 客户机回退到 1000 → 事故。教训：
// **dev 覆盖过的关键 env 必须同步进交付模板**，否则生产行为和开发环境不一致。
// 部署到新环境时可按模型上下文窗口的 30%~50% 再调，通常 6000~20000。
const MAX_CONTEXT_TOKENS = Number(process.env.MAX_CONTEXT_TOKENS) || 6000 // 上下文 token 上限

// 模型响应空闲超时：距上一个 chunk 超过这个时间没有任何输出，就主动中止本轮。
// 为什么是"空闲"而不是"总时长"：深度思考模型（reasoner）可能思考一两分钟才出字，
// 但只要持续有输出就是正常的；固定总超时会误杀长回答。空闲超时只抓"真挂住"——
// key 余额耗尽、上游连接僵死、网络黑洞这类一个字都不返回的情况，线上偶发"转圈不返回"多是这个。
// 默认 120 秒；0 = 关闭（回滚用）。用环境变量覆盖，便于Gray release/故障回滚。
const MODEL_IDLE_TIMEOUT_MS = (() => {
  const n = Number(process.env.MODEL_IDLE_TIMEOUT_MS)
  return Number.isFinite(n) && n > 0 ? n : (n === 0 ? 0 : 120000)
})()

// ===== 2. token 统计：DeepSeek 未提供官方 npm 分词库，这里用 cl100k_base 编码做近似统计 =====
// 放在模块顶层只执行一次：getEncoding() 要加载几 MB 词表，
// 若写在 getTextToken 内部，每次统计都会重新加载，一段 20 条消息的对话就能把 CPU 打满。
const tokenizer = getEncoding('cl100k_base')

/**
 * 估算单段文本的 token 数量
 * 注意：cl100k_base 是 GPT 的词表，不是 DeepSeek 的，中文约 1 字 ≈ 1~1.5 token。
 * 裁剪只需要"相对准"，不需要绝对准——知道自己在用近似值，比追求精确更重要。
 * @param {string} text - 输入的文本
 * @returns {number} - 计算得到的 token 数量
 */
function getTextToken(text) {
  if (!text) return 0
  return tokenizer.encode(String(text)).length
}

/**
 * 取出单条消息用于统计 token 的文本。
 *
 * 为什么必须有这个函数：AI SDK 消息的 content 可能是字符串，也可能是 parts 数组
 * （text / tool-call / tool-result / file）。如果直接 String(content)，
 * 数组会变成 "[object Object],[object Object]" —— 长度统计完全错，而且不报错，静默出错。
 */
function modelMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map(part => {
      if (typeof part === 'string') return part
      if (part?.type === 'text') return part.text || ''
      if (part?.type === 'tool-call') return `${part.toolName}${JSON.stringify(part.input ?? {})}`
      if (part?.type === 'tool-result') {
        const value = part.output?.value
        return typeof value === 'string' ? value : JSON.stringify(value ?? '')
      }
      return '' // 图片等非文本 part 不计入：图片按像素计费，是刻意留出的盲区
    })
    .join('')
}

/**
 * 统计 messages 数组中所有文本的 token 数量
 * @param {Array} messages - 消息数组
 * @returns {number} - 计算得到的 token 数量
 */
function countMessagesToken(messages) {
  let totalToken = 0
  for (const msg of messages) {
    const roleToken = getTextToken(msg.role)
    const contentToken = getTextToken(modelMessageText(msg))
    totalToken += roleToken + contentToken
    // 真实计费还包含 role、消息分隔符等结构开销，只按正文算会低估 10%~20%
    totalToken += 8
  }
  return totalToken
}

// ===== 3. 上下文裁剪：四级优先级（Phase 3，2026-12-02）=====
//
// 旧实现是一级 shift：从头一条条删。它保住了"对话链完整"，但会连带删掉
// 会话开头的硬事实（1+1 那次计算、用户明确说过的约束）——模型不是撒谎，
// 是真的没看见。2026-11-30 的实录是：第 1 轮算过 1+1，第 4 轮模型坚称没算过。
//
// 现在按"删了损失多大"分四级，超限依次删：
//   P0 核心锚点  —— 永不删：最近 3 轮 user + 最后一条 assistant + planSteps 当前步骤
//                  （含它配对的 assistant）。这些是"删了就答错"的事实。
//   P3 可选 system 背景 —— 先删。system 常驻约束走 instructions 注入（见
//                  buildAttachmentSystemPrompt / buildMemorySystemPrompt），
//                  留在 messages 里的 system 多为可再生的背景说明。
//   P2 低分 RAG 结果  —— 次删。工具文本里带「相关度：0.xxx」（agui-tools.js 写的），
//                  分数越低越先走。检索结果是可重新查的，不是用户说过的话。
//   P1 最老历史     —— 最后才动，仍然从最老开始，保住因果链。
//
// 两条不能破的硬约束：
//   ① 至少保留 10 条：宁可超预算也不把对话删空（老版本的兜底，继续有效）；
//   ② tool 结果必须有配对的 assistant：删 assistant 时连带删它的 tool 结果，
//      反过来只删 tool 结果是安全的（工具失败时长这样）。悬空 tool 会让
//      provider 直接 400（tool message without preceding tool_calls）。
//
// 为什么从消息本身识别，而不给调用方加第三个参数：
//   planSteps 状态在 AG-UI 的 state.plan 里、rerank 分在工具结果文本里，
//   都要往调用链传一层。保持 trimMessages(messages, limit) 签名不变，
//   Phase 3 就只改这一个文件，出事可以整文件 git revert。

/** 最近几轮 user 视为硬锚点：3 轮足够覆盖"刚才说过什么"，再多会挤掉裁剪空间 */
const P0_RECENT_USER_ROUNDS = 3

/** 从一条消息里取出它声明的 toolCallId 集合（兼容老 toolCalls 与新 content parts 两种格式） */
function collectToolCallIds(message) {
  const ids = new Set()
  for (const c of message?.toolCalls || []) {
    const id = c?.id || c?.toolCallId
    if (id) ids.add(id)
  }
  for (const part of (Array.isArray(message?.content) ? message.content : [])) {
    if (part?.type === 'tool-call') {
      const id = part.toolCallId || part.id
      if (id) ids.add(id)
    }
  }
  return ids
}

/** 这条 tool 结果是不是 planSteps 工具产生的（当前执行步骤的锚点） */
function isPlanStepResult(list, index) {
  const msg = list[index]
  if (msg?.role !== 'tool') return false
  const callIds = collectToolCallIds(msg)
  if (!callIds.size) return false
  for (let j = index - 1; j >= 0; j--) {
    if (list[j].role !== 'assistant') continue
    for (const c of list[j].toolCalls || []) {
      const name = c?.name || c?.function?.name || ''
      if (callIds.has(c?.id || c?.toolCallId) && /plansteps/i.test(String(name))) return true
    }
    for (const part of (Array.isArray(list[j].content) ? list[j].content : [])) {
      if (part?.type === 'tool-call' && callIds.has(part.toolCallId || part.id) && /plansteps/i.test(String(part.toolName || ''))) return true
    }
  }
  return false
}

/**
 * 取 RAG 结果的最低相关度；不是 RAG 结果返回 null。
 * agui-tools.js 的工具文本固定格式：`【片段N】相关度：0.123\n来源：...`
 * 只在 tool 消息里认这个格式——user 引用的话不算，避免误伤用户原话。
 */
function ragScoreOf(message) {
  if (message?.role !== 'tool') return null
  const text = modelMessageText(message)
  if (!text.includes('【片段') || !text.includes('相关度')) return null
  const scores = [...text.matchAll(/相关度：\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1]))
  return scores.length ? Math.min(...scores) : null
}

/** 删 assistant 时，它后面同一轮里配对的 tool 结果必须一起走 */
function pairedToolResultIndices(list, index) {
  if (list[index]?.role !== 'assistant') return []
  const callIds = collectToolCallIds(list[index])
  if (!callIds.size) return []
  const out = []
  for (let j = index + 1; j < list.length; j++) {
    if (list[j].role === 'tool' && callIds.has(list[j].toolCallId)) out.push(j)
    if (list[j].role === 'user') break // 下一轮开始，工具结果不会跨轮配对
  }
  return out
}

/** 当前这批消息里永不删除的索引（每轮重算，避免 splice 后索引漂移） */
function p0Indices(list) {
  const keep = new Set()
  let rounds = 0
  for (let i = list.length - 1; i >= 0 && rounds < P0_RECENT_USER_ROUNDS; i--) {
    if (list[i]?.role === 'user') { keep.add(i); rounds++ }
  }
  // 最后一条 assistant 是"模型刚说过的话"，删了会让它否认上一轮结论
  const lastAssistant = list.findLastIndex(m => m?.role === 'assistant')
  if (lastAssistant >= 0) keep.add(lastAssistant)
  // planSteps 当前步骤 + 它配对的 assistant
  for (let i = 0; i < list.length; i++) {
    if (!isPlanStepResult(list, i)) continue
    keep.add(i)
    for (let j = i - 1; j >= 0; j--) {
      if (list[j].role !== 'assistant') continue
      if (collectToolCallIds(list[j]).has(list[i].toolCallId)) keep.add(j)
      break
    }
  }
  return keep
}

/**
 * 消息 token 裁剪：按 P0 → P3 → P2 → P1 的优先级丢弃。
 *
 * @param {Array} messages - 原始消息（不会被修改）
 * @param {number} maxTokenLimit - 目标 token 上限
 * @returns {{trimmedMessages: Array, isTrimmed: boolean, droppedCount: number, droppedByTier: {p3:number,p2:number,p1:number}}}
 */
function trimMessages(messages, maxTokenLimit = MAX_CONTEXT_TOKENS) {
  // structuredClone 是"不修改入参"的承诺：/agui 里 aguiMessages 后面还要用来下发
  // MESSAGES_SNAPSHOT，被裁剪的话前端拿到的历史就是残缺的。
  const msgList = structuredClone(messages)
  const droppedByTier = { p3: 0, p2: 0, p1: 0 }
  let isTrimmed = false

  // 只靠 token 条件会一直删到空数组 → 模型收到 messages: [] 直接 400。
  // length > 10 是"宁可超上下文，也不能把对话删空"的兜底，和老版本一致。
  while (countMessagesToken(msgList) > maxTokenLimit && msgList.length > 10) {
    const keep = p0Indices(msgList)
    const lastSystem = msgList.findLastIndex(m => m?.role === 'system')
    let victims = []
    let tier = ''

    // P3：最老的可选 system 背景（保留最后一条 system 当硬约束）
    for (let i = 0; i < msgList.length && !victims.length; i++) {
      if (msgList[i]?.role === 'system' && i !== lastSystem && !keep.has(i)) {
        victims = [i]; tier = 'p3'
      }
    }
    // P2：相关度最低的 RAG 工具结果
    if (!victims.length) {
      let lowestScore = Infinity
      let lowestIndex = -1
      for (let i = 0; i < msgList.length; i++) {
        if (keep.has(i)) continue
        const score = ragScoreOf(msgList[i])
        if (score !== null && score < lowestScore) { lowestScore = score; lowestIndex = i }
      }
      if (lowestIndex >= 0) { victims = [lowestIndex]; tier = 'p2' }
    }
    // P1：最老的可删消息（assistant 要连带删它的 tool 结果）
    if (!victims.length) {
      for (let i = 0; i < msgList.length; i++) {
        if (keep.has(i)) continue
        victims = [i, ...pairedToolResultIndices(msgList, i)]
        tier = 'p1'
        break
      }
    }
    // 只剩 P0 锚点：宁可超预算，也不破坏硬事实
    if (!victims.length) break

    // 必须倒序 splice：一组 victim 常是「assistant + 它的 tool 结果」，
    // 正序删会让后面的索引前移，把下一条无辜消息删掉。
    const unique = [...new Set(victims)].sort((a, b) => b - a)
    for (const i of unique) msgList.splice(i, 1)
    droppedByTier[tier] += unique.length
    isTrimmed = true
  }

  // 收尾：开头若有孤立 tool 结果（它的 assistant 在更早被裁掉了），一并清掉。
  // 老版本在循环里做这件事，现在成对删除已经覆盖大多数情况，这里兜底。
  while (msgList.length && msgList[0]?.role === 'tool') msgList.shift()

  return {
    trimmedMessages: msgList,
    isTrimmed,
    // 口径是"长度差"而不是删除次数：一次可能删掉一整组配对
    droppedCount: messages.length - msgList.length,
    // 给 eval / 管理台看：证明它真的按 P3→P2→P1 顺序删，不是又变回 shift
    droppedByTier
  }
}

/**
 * 生成附件清单系统提示。
 * 聊天请求里只有文本，模型本身看不到附件；把本次会话的附件清单和内容预览作为 instructions 注入，
 * 模型才知道用户上传了什么，也才会在"这是什么"这类短问题下去检索附件。
 *
 * 为什么走 instructions（system）而不是塞进 messages：
 *   ① system 优先级更高，模型更愿意遵守；
 *   ② 不污染对话历史，前端看不到这坨提示；
 *   ③ 每轮重新生成，附件增删自动同步。
 * 为什么"处理规则"也写在 system 里，而不只写在工具 description 里：
 *   工具描述只在模型考虑调工具时被重点阅读；system 是每轮常驻的约束。
 *   前者影响"怎么调"，后者影响"要不要调"。
 */
function buildAttachmentSystemPrompt(sessionId) {
  if (!sessionId) return ''
  const files = getSessionFiles(sessionId)
  // 返回 '' 而不是 null：调用处是 `instructions || undefined`，
  // 空字符串和 undefined 在 AI SDK 里不等价，空 system 消息可能被当成有效内容发出。
  if (!files.length) return ''
  const list = files
    .map((file, index) => {
      const size = `${(file.size / 1024).toFixed(1)} KB`
      if (file.kind === 'image') {
        // 措辞必须准确：图片挂在"它上传时的那条消息"上，不在当前这句话里。
        // 写成"已随消息一起提供"会引导模型把图当成本轮的附件，
        // 于是用户聊别的事，它也要先声明一句"图和这个问题无关"。
        return `【附件${index + 1}】${file.fileName}（${size}，图片）\n说明：图片挂在它上传时的那条用户消息上，可回看；若本轮提问与图片无关，不要提及它。`
      }
      return `【附件${index + 1}】${file.fileName}（${size}，共 ${file.chunkCount} 个片段）\n内容预览：${file.preview}`
    })
    .join('\n\n')
  return `用户在本次对话中上传了以下附件（仅本次会话有效）：\n\n${list}\n\n处理规则：
1. 用户询问“这是什么”“总结一下”“帮我看看”等涉及附件的问题时，文本附件必须先调用 searchKnowledgeBase 工具检索原文，再基于检索结果回答；图片附件挂在其上传的那条消息上，直接查看图片回答即可。
2. 回答附件内容时以原文或图片实际内容为准，说明内容来自哪个附件，不要编造。
3. 如果文本附件解析不到有效文本（例如扫描版 PDF），如实告诉用户，并建议提供文字版。
4. 用户明确要求删除某个附件时，调用 deleteSessionFile 并在入参里传完整文件名；该工具会先暂停等待用户确认。`
}

/**
 * 生成长期记忆系统提示。
 * 与附件清单同理走 instructions：不污染对话历史、每轮自动同步、优先级高。
 * 为什么注入而不是给模型一个"查询记忆"工具：
 *   记忆数量有上限（默认 50 条、每条 ≤200 字），全量注入也就几百 token，
 *   一次到位比"模型要先决定查一次再等结果"更可靠——查询式记忆容易漏查。
 *
 * ===== 记忆的新旧与冲突 =====
 * 每条记忆带"记录于日期"注入：偏好会漂移（三年前喜欢花生 → 现在喜欢坚果），
 * 没有时间的记忆列表里两条矛盾的偏好无法分谁新谁旧，模型只能瞎猜。
 * 冲突处理规则写在 system 而不是工具 description：工具描述只在模型考虑调工具时
 * 被重点阅读，"发现矛盾要更新记忆"是每轮都该生效的常驻约束。
 *
 * ===== v6 改造：注入内容由路由层预先构建 =====
 * 原来这里是"listMemories 全量注入"。现在改成"核心记忆全量 + 一般记忆按需检索"，
 * 而检索需要向量 embedding（异步）。但本文件必须保持**同步**——
 * prepareChatStream 里 await 掉 streamText 就会让流式彻底失效。
 * 所以异步部分拆到 memory-context.js，由路由层先 await 出结果，
 * 通过 memoryContext 参数传进来。本函数退化成"渲染 + 兜底"：
 *   传了 memoryContext → 用它；
 *   没传（老调用方 / 检索失败）→ 回落到全量注入，行为与从前一致。
 *
 * @param {string} userId 用户 id；没传（老调用方）返回空串，行为与从前一致
 * @param {{prompt?:string}} [memoryContext] 路由层预构建的记忆上下文
 */
function buildMemorySystemPrompt(userId, memoryContext) {
  if (!userId) return ''
  // 路由层已经构建好上下文 → 直接用
  if (memoryContext && typeof memoryContext.prompt === 'string' && memoryContext.prompt) {
    return memoryContext.prompt
  }
  // 兜底：全量注入（老行为）。记忆条数不多时它仍然是对的，
  // 而且它保证了"检索链路出任何问题时，模型至少还能看到用户的身份与硬约束"。
  const memories = listMemories(userId)
  if (!memories.length) return ''
  const list = memories
    .map((m, i) => {
      // createdAt 是毫秒时间戳，转成模型可读的日期；日期帮助模型判断哪条更新
      const date = new Date(m.createdAt).toLocaleDateString('zh-CN')
      return `${i + 1}.（记录于 ${date}）${m.content}`
    })
    .join('\n')
  return `以下是系统长期记住的、关于这位用户的稳定事实（跨会话有效，按时间从早到晚排列）：\n${list}\n\n使用规则：
1. 回答时自然运用这些事实（比如用用户的称呼），但不要生硬复述"系统记忆里写着"。
2. 这些事实与对话中的新信息冲突时，以对话中的新信息为准。
3. 如果对话中出现了与记忆矛盾的新偏好或新事实（例如记忆里"喜欢吃花生"、用户现在说"喜欢吃坚果"），必须更新记忆：先调用 forget 删除旧的那条，再调用 remember 保存新的——只 remember 不 forget 会让两条矛盾记忆长期共存。`
}

/**
 * 把文本 / 结构化 content 统一成 parts 数组。
 *
 * 存在的意义：content 有两种合法形态（字符串、parts 数组），直接 String() 会毁掉数组形态。
 * 这里只保留文本语义，原样透传已有的结构化 part，空内容一律丢掉（避免发出空 text part）。
 * @param {string|Array|undefined|null} content
 * @returns {Array} parts 数组
 */
function toContentParts(content) {
  const parts = []
  if (typeof content === 'string') {
    if (content) parts.push({ type: 'text', text: content })
    return parts
  }
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        if (part) parts.push({ type: 'text', text: part })
      } else if (part) {
        parts.push(part) // 已经是结构化 part，原样保留
      }
    }
    return parts
  }
  // 既不是字符串也不是数组（数字等异常输入）：转成文本，保证内容不丢
  if (content != null) parts.push({ type: 'text', text: String(content) })
  return parts
}

/**
 * 数一数这组消息里到底挂了几张图（file part 个数）。
 *
 * 为什么单独写一个函数而不是用 images.length：
 * 图片现在挂在"它上传时的那条消息"上，所以"本轮带不带图"和"会话里存了几张图"
 * 是两个不同的问题。模型选择、日志里的 imageCount 都必须用前者，
 * 否则就会出现"用户早就不聊图了，模型却一直被当成视觉任务"。
 */
function countImageParts(messages) {
  let total = 0
  for (const message of messages || []) {
    if (!Array.isArray(message?.content)) continue
    for (const part of message.content) {
      if (part?.type === 'file') total += 1
    }
  }
  return total
}

/**
 * 数"最后一条 user 消息"里挂了几张图 —— 也就是"这一轮用户真正新带来的图"。
 *
 * 和 countImageParts 的区别只在用途：
 *   countImageParts     → 决定用哪个模型（历史里有图也必须视觉模型，否则图看不见）
 *   countLastUserImages → 决定要不要给用户弹"已切换模型"提示
 * 历史里躺着旧图时，模型确实得用视觉的，但用户这轮没传图，
 * 跟他说"本轮已自动切换"只会让人以为系统搞错了。
 */
function countLastUserImages(messages) {
  const list = messages || []
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role !== 'user') continue
    return countImageParts([list[i]])
  }
  return 0
}

/**
 * 决定本轮把哪些图片交给模型，以及"本轮算不算带图"（选模型、日志口径都用它）。
 *
 * 三种情况，只有第一种是常态：
 *   ① 消息里已经有图（aguiToChatMessages 按上传位置挂好的）→ 原样放行，一张不加；
 *   ② 消息里没图、会话里也没存过图 → 什么也不做（新会话就该是纯文本）；
 *   ③ 消息里没图、会话里存过图 → 只可能是"带图那条历史消息被裁剪删了"，
 *      把最近一张补挂到最后一条 user，并附一行说明它不是本条消息自带的。
 *
 * 为什么只补"最近一张"而不是全部：用户追问的几乎总是最后发的那张；
 * 把历史里所有图都塞回来，等于用裁剪省下的 token 又花回去，还会让模型分不清在问哪张。
 *
 * @param {Array} messages 已经裁剪过的 AI SDK 消息
 * @param {Array} sessionImages 该会话存过的图片（getSessionImages 的返回值）
 * @param {{allowFallback?: boolean}} [options] allowFallback=false 时禁用兜底（见下方"裁剪才兜底"）
 * @returns {{messages: Array, imageCount: number, usedFallback: boolean}}
 */
function planImageMount(messages, sessionImages = [], options = {}) {
  const imagesInMessages = countImageParts(messages)
  if (imagesInMessages > 0) return { messages, imageCount: imagesInMessages, usedFallback: false }
  if (!sessionImages.length) return { messages, imageCount: 0, usedFallback: false }
  // 兜底只在"确实发生了裁剪"时才允许。
  //
  // 为什么加这道闸：兜底原本的假设是"图本来在消息里，被裁剪删掉了"。
  // 但实际还有另一种情况——这个会话早先传过图，本轮提问压根不想带图，
  // 于是"消息里没图 + 会话里有图"同样成立，兜底就把旧图硬塞回最后一条 user，
  // 结果是：每轮都被判成视觉任务、每轮都弹"已切换视觉模型"，用户觉得莫名其妙。
  // 用 isTrimmed 区分这两者最可靠：没裁剪还找不到图，说明这轮本来就不该有图。
  if (options.allowFallback === false) return { messages, imageCount: 0, usedFallback: false }
  const latest = sessionImages[sessionImages.length - 1]
  return {
    messages: attachImagesToLastUserMessage(messages, [latest], {
      note: '（注：这张图是用户此前上传的，不在本条消息里；如果本轮问题与它无关，不要提及它。）'
    }),
    imageCount: 1,
    usedFallback: true
  }
}

/**
 * 把图片挂到最后一条 user 消息上。
 *
 * 现在的唯一用途是**裁剪兜底**（见 prepareChatStream）：正常情况下图片由
 * index.js 的 aguiToChatMessages 按"哪条消息传的图就挂回哪条"就地挂好。
 * 只有"带图的那条历史消息被 token 裁剪整条删掉"时，才用这个函数把最近一张图补回来，
 * 否则用户追问"这张图里是什么"时模型会突然说看不见图。
 *
 * 为什么必须挂"最后一条 user"：DeepSeek 只接受 user 消息携带图片，挂到 assistant 上会被拒。
 * 为什么用 type:'file' 而不是 'image'：AI SDK v7 已废弃 image part，统一用 file part 承载。
 *
 * @param {Array} messages AI SDK 消息
 * @param {Array} images 要挂的图片（含 mimeType / base64）
 * @param {{note?: string}} [options] note 会作为一行文本追加在正文后，用来告诉模型
 *        "这张图是之前传的，不是这句话带的"，避免它反过来曲解本轮问题
 */
function attachImagesToLastUserMessage(messages, images, options = {}) {
  if (!images.length) return messages
  const list = messages.map(message => ({ ...message })) // 浅拷贝：只替换元素，不改原数组和原对象
  const lastUserIndex = list.map(message => message.role).lastIndexOf('user')
  if (lastUserIndex < 0) return list

  // ⚠️ 这里曾经是 String(content)：一旦 content 是数组，会变成 "[object Object]"，
  // 带图片时用户说的话会整段消失（且不报错）。现在统一走 toContentParts 归一化。
  const contentParts = toContentParts(list[lastUserIndex].content)
  if (options.note) contentParts.push({ type: 'text', text: options.note })
  const imageParts = images.map(image => ({
    type: 'file',
    mediaType: image.mimeType,
    data: { type: 'data', data: image.base64 } // session-files 里已把 Buffer 转成 base64
  }))

  // 保留原消息的其它字段（如 id），只替换 content，避免下游依赖 id 的地方拿不到值
  list[lastUserIndex] = {
    ...list[lastUserIndex],
    role: 'user',
    content: [...contentParts, ...imageParts]
  }
  return list
}

// ===== 3. 模型客户端：按 API Key 缓存 =====
// 以前是全局单例（platformKey -> 一个 client）。租户自带 Key（BYOK）之后，
// 不同租户要用不同 Key 调 DeepSeek，单例会让客户 A 的用量记到平台账上——
// 这不是实现细节，是计费正确性问题。改成 Map<apiKey, client>：
// 用哪个 Key 由"当前租户配了什么"决定，没配就用平台自己的 Key（老行为不变）。
let deepseekClients = new Map()

/**
 * 取当前上下文应该用的模型客户端。
 * 租户在注册表里配了 providerKey（加密存储）→ 用租户自己的 Key；
 * 没配 / 默认租户 / 注册表读不到 → 回落 DEEPSEEK_API_KEY，与改造前逐字节一致。
 *
 * 接入地址（baseURL）由 DEEPSEEK_BASE_URL 决定，不设就是官方地址。
 * 缓存键必须把 baseURL 一起带上：内网客户改网关地址后如果没重启进程，
 * 光按 apiKey 命中缓存就会继续用旧地址，请求打到老网关上——现场表现为
 * "配置明明改了却不生效"，是这个改造最容易踩的坑。
 */
function getDeepSeekClient() {
  const tenantId = tenant.getTenantId()
  const apiKey = (tenantId && tenantId !== tenant.DEFAULT_TENANT
    ? tenant.getTenantProviderKey(tenantId)
    : null) || process.env.DEEPSEEK_API_KEY
  if (!apiKey) throw new Error('.env 缺少 DEEPSEEK_API_KEY')
  const baseURL = modelProvider.resolveBaseUrl()
  const cacheKey = `${baseURL || 'official'}::${apiKey}`
  if (!deepseekClients.has(cacheKey)) {
    deepseekClients.set(cacheKey, modelProvider.createProvider(apiKey))
  }
  return deepseekClients.get(cacheKey)
}

/**
 * 默认的单步日志：打印每一步的工具调用与返回，便于观察 ReAct 循环。
 * 用闭包存住 tag，避免每个调用点重复写日志格式。
 */
function defaultStepLogger(tag) {
  return (step) => {
    console.log(`\n📌 [${tag}] ReAct 单步完成：`)
    console.log('当前步数：', step.stepNumber)
    console.log('工具调用：', step.toolCalls)
    console.log('工具返回：', step.toolResults)
  }
}

/**
 * 给一次流式生成装"空闲看门狗"：距上一次输出超过 MODEL_IDLE_TIMEOUT_MS 就中止。
 *
 * 实现要点：
 *   - 每收到一个 chunk 就重置计时器（通过 streamText 的 onChunk 回调调用 touch()）。
 *     所以正常情况下（哪怕模型想很久但持续吐字）永远不超时；只有"一个字都不来"才触发。
 *   - 与客户端断开信号合并：AbortSignal.any 是 Node 20.3+ 内置，任一触发都会中止。
 *   - 超时时给一个可识别的 reason，协议层能把它转成明确的 RUN_ERROR，
 *     而不是让用户面对一个无声结束的空回复。
 *   - 计时器必须 unref()：否则短命脚本/测试进程会被这个 2 分钟的 timer 吊住不退出。
 *
 * @param {AbortSignal} [clientSignal] 客户端断开信号（可选）
 * @param {string} logTag 日志前缀
 * @returns {{signal: AbortSignal, touch: Function, timedOut: Function, cleanup: Function}}
 */
function createIdleWatchdog(clientSignal, logTag) {
  if (!MODEL_IDLE_TIMEOUT_MS) {
    // 超时功能关闭：只透传客户端信号，行为与改造前完全一致
    return {
      signal: clientSignal,
      touch: () => {},
      timedOut: () => false,
      cleanup: () => {}
    }
  }

  const controller = new AbortController()
  let timer = null
  let didTimeout = false

  const arm = () => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      didTimeout = true
      console.warn(`[${logTag}] 模型响应空闲超过 ${MODEL_IDLE_TIMEOUT_MS}ms，主动中止本轮`)
      controller.abort(new Error('模型响应超时（长时间无输出）'))
    }, MODEL_IDLE_TIMEOUT_MS)
    timer.unref() // 不阻止进程退出
  }

  arm()
  const signals = clientSignal ? [clientSignal, controller.signal] : [controller.signal]
  return {
    signal: AbortSignal.any(signals),
    touch: arm, // 每个 chunk 调一次，重置空闲计时
    timedOut: () => didTimeout,
    cleanup: () => { if (timer) clearTimeout(timer) }
  }
}

// ===== 4. 主入口：把消息变成一次模型调用 =====
/**
 * 准备并启动一次模型流式生成（两个端点共用）
 *
 * 执行顺序不是随便排的：trim → instructions → images → attach → 选模型 → streamText
 *   · trim 必须在 attach 之前：裁剪会让消息整体位移、甚至删掉某条 user 消息，
 *     先挂图片后裁剪可能把"唯一带图片的那条消息"删掉，模型就看不见图了；
 *   · 选模型必须在 attach 之后：因为要依赖 images.length 判断走视觉模型还是推理模型。
 *
 * 注意：这里同步返回 result，不 await —— streamText 返回的对象是 thenable，
 * 一旦 await 就会等到"全量生成完"，流式彻底失效（表现是前端卡很久然后一次性刷出全文）。
 * 这是整个项目最容易被改坏的一行。
 *
 * @param {object} params
 * @param {Array} params.messages 已经是 AI SDK 格式的消息（不含 system 角色——AI SDK 禁止）
 * @param {string} [params.systemPrompt] 调用方自带的系统提示（如 OpenAI 兼容端点收到的 system 消息），
 *        与附件清单 instructions 拼接后走 streamText 的 instructions 选项
 * @param {string} [params.sessionId] 会话 id，用于取本次会话的附件
 * @param {string} [params.userId] 用户 id，用于注入跨会话长期记忆（OpenAI 端点与 /agui 都要传）
 * @param {{prompt?:string}} [params.memoryContext] 路由层预构建的记忆上下文（memory-context.js）。
 *        传了就用它；不传则回落到"全量注入"的旧行为。
 * @param {object} params.tools 工具集合（含 execute）
 * @param {AbortSignal} [params.abortSignal] 客户端断开时中止模型流
 * @param {Function} [params.onFinish] 生成结束回调（协议层写自己的结束事件）
 * @param {Function} [params.onStepFinish] 覆盖默认的单步日志
 * @param {string} [params.model] 调用方指定的模型 id（须在 models.js 注册表内）；不传则按 thinking 选默认
 * @param {boolean} [params.thinking] 深度思考开关：仅在未显式指定 model 时生效（true=reasoner，false=chat）
 * @param {string} [params.logTag] 日志前缀，区分是哪个端点
 * @returns {{result: object, meta: {modelId: string, reasoning: boolean, modelNotice?: string, isTrimmed: boolean, droppedCount: number, imageCount: number, inputCount: number, tokenCount: number}}}
 */
function prepareChatStream({
  messages,
  systemPrompt,
  sessionId,
  userId,
  memoryContext,
  model,
  thinking,
  tools,
  abortSignal,
  onFinish,
  onStepFinish,
  logTag = 'chat'
}) {
  // 空闲看门狗：合并客户端断开信号，持续有输出就一直续期，只有长时间无输出才中止。
  // cleanup 必须在流消费结束（含异常）时调用，见协议层 finally。
  const watchdog = createIdleWatchdog(abortSignal, logTag)
  const { trimmedMessages, isTrimmed, droppedCount } = trimMessages(messages) // 控制上下文长度
  // 系统提示三路来源拼成一份：调用方自带（OpenAI 兼容端点转发的 system 消息）
  // + 附件清单（本次会话）+ 长期记忆（跨会话，按用户）。
  // filter(Boolean) 去掉空段再 join，避免出现连续空行；都为空时 instructions 为 ''，
  // 调用处 `|| undefined` 会把它转成不传。
  // 安全边界固定排第一：它约束的是"后面所有资料"，必须比资料先被模型读到。
  const instructions = [
    SAFETY_INSTRUCTIONS,
    LANGUAGE_INSTRUCTION,
    systemPrompt,
    buildMemorySystemPrompt(userId, memoryContext), // 记忆放附件清单前面：身份类信息比"上传了什么"更靠前
    buildAttachmentSystemPrompt(sessionId)
  ].filter(Boolean).join('\n\n')
  // ===== 图片：正常情况已经由 aguiToChatMessages 挂好了，这里只剩"裁剪兜底" =====
  // 抽成 planImageMount 是为了能脱离模型 API 单测：这段的错法都很隐蔽
  // （多挂一张 = 多花钱还污染语义，少挂一张 = 追问旧图时突然"看不见"）。
  const { messages: modelMessages, imageCount } = planImageMount(trimmedMessages, getSessionImages(sessionId), {
    // 没发生裁剪 → 消息里找不到图就是这轮本来没图，不要拿会话里的旧图来凑
    allowFallback: isTrimmed
  })
  // 选模型：带图强制视觉模型、显式指定优先、否则由深度思考开关决定（规则细节见 models.js）
  // 依赖的是上面算出来的 imageCount，而不是"会话里有没有图"
  const picked = resolveModel({ requested: model, thinking, hasImages: imageCount > 0 })
  // 提示只在"本轮最后一条 user 消息确实带了图"时给。
  // 历史里的旧图也会让 imageCount > 0（必须走视觉模型，否则看不见图），
  // 但那不是"用户这轮上传了图片"，照原样提示会变成"我没传图，怎么说我切了视觉模型"。
  const modelNotice = countLastUserImages(modelMessages) > 0 ? picked.notice : ''
  const modelId = picked.modelId
  // 备用模型：主用快速模型时备份到思考模型（可能是"这类问题快速模型处理不了"），
  // 其他情况一律备份到最便宜的快速模型。固定两档，不会原地打转。
  const fallbackId = modelId === MODEL_FAST ? MODEL_REASONING : MODEL_FAST
  // 用 middleware 包一层：建流阶段失败（模型服务 5xx / 网络断 / 模型名不支持）自动换模型重试。
  // 之所以不在协议层 catch 重试：流一旦开始发事件，换模型重放会让前端收到两套事件。
  const modelWithFallback = wrapLanguageModel({
    model: getDeepSeekClient()(modelId),
    middleware: createFallbackMiddleware({
      primaryId: modelId,
      fallbackId,
      getModel: id => getDeepSeekClient()(id),
      onFallback: info => console.warn(`[model] 主模型失败，降级重试：${info.from} → ${info.to}｜原因：${info.error.slice(0, 160)}`)
    })
  })

  const result = streamText({
    model: modelWithFallback,
    instructions: instructions || undefined,
    messages: modelMessages,
    tools,
    // 这是"多步自主循环"的开关。不写它，AI SDK 默认跑一步就停：
    // 模型调完一次工具就结束，不会基于工具结果继续推理。
    stopWhen: stepCountIs(MAX_AGENT_STEPS),
    // 条件展开而不是直接传 undefined：某些 provider 把显式 undefined 当成"传了空值"而报错
    ...(watchdog.signal ? { abortSignal: watchdog.signal } : {}),
    // 每个 chunk 续期一次空闲计时器：真正在输出的流（哪怕很慢）永远不会被误杀
    onChunk: () => watchdog.touch(),
    onStepFinish: onStepFinish || defaultStepLogger(logTag),
    ...(onFinish ? { onFinish } : {})
  })

  return {
    result,
    // 空闲看门狗的收尾接口：流消费结束（含异常/客户端断开）后必须调 cleanup 清计时器；
    // timedOut() 让协议层能区分"超时中止"与"正常结束/用户取消"，下发正确的结束事件。
    cleanupWatchdog: watchdog.cleanup,
    didTimeout: watchdog.timedOut,
    // meta 让协议层能打印/下发"裁了几条、用的哪个模型、图片几张"，不用自己再算一遍。
    // 注意 tokenCount 算的是 modelMessages（已含图片 part，但图片不计 token），
    // 与裁剪时算的入参口径不完全一致，看日志时别把两个数直接对比。
    meta: {
      modelId,
      // reasoning 让协议层/前端知道"这轮到底思不思考"：思考模型才会有 reasoning 流，
      // 前端据此决定要不要预留"思考中"的占位，而不是等第一条 reasoning-delta 出现才反应过来
      reasoning: picked.reasoning,
      // 用户这轮确实传了图、但他选的模型不支持图片时，这里带着"已自动切换"的原因，
      // 由协议层下发成一条提示。历史旧图导致的切换不走这里（见上面 modelNotice 的说明）
      modelNotice,
      isTrimmed,
      droppedCount,
      imageCount,
      inputCount: messages.length,
      tokenCount: countMessagesToken(modelMessages)
    }
  }
}

module.exports = {
  prepareChatStream,
  trimMessages,
  countMessagesToken,
  getTextToken,
  toContentParts, // 导出供单测：数组/字符串两种形态都要覆盖
  attachImagesToLastUserMessage, // 导出供单测
  countImageParts, // 导出供单测：判断"消息里挂了几张图"
  countLastUserImages, // 导出供单测：判断"本轮新带来几张图"（决定要不要提示切模型）
  planImageMount, // 导出供单测：正常挂载 / 裁剪兜底 / 干脆没图，三种分支都要覆盖
  buildAttachmentSystemPrompt,
  buildMemorySystemPrompt,
  LANGUAGE_INSTRUCTION, // 导出供单测：锁住「思考过程用中文」这条常驻约束
  MODEL_REASONING,
  MODEL_FAST,
  MODEL_VISION,
  DEFAULT_MODEL,
  MAX_AGENT_STEPS,
  MAX_CONTEXT_TOKENS
}
