/**
 * memory-auto.js —— 一轮对话结束后的异步事实抽取（不阻塞响应）
 *
 * ===== 为什么需要它 =====
 * 原来记忆完全依赖模型主动调 remember 工具：模型不调，用户透露的偏好就丢了。
 * 这里在一轮对话收尾后，把"用户说的话 + 模型的回答"交给 extractFacts 抽候选事实，
 * 再逐条走 judgeMemory 判定后写库。这样"没明确说记住"的稳定偏好也能沉淀下来。
 *
 * ===== 两条硬约束 =====
 * ① 不阻塞：调用方 fire-and-forget，不 await。抽取要额外跑一次 LLM（约 1-2s），
 *    绝不能让用户对着 SSE 流多等这段时间。
 * ② 必须过判定：extractFacts 只挑候选，不知道库里已有什么。直接 addMemory
 *    会把同一件事反复抽成新记忆，很快撑爆 MEMORY_CAP=50。
 *    所以每条候选都调用 writeFactWithJudgement（内部走 ADD/UPDATE/NOOP）。
 *
 * ===== 开关与降噪 =====
 * MEMORY_AUTO_EXTRACT=0 可整体关掉（老行为：只靠模型主动调 remember）。
 * 只处理"有实质内容的轮次"：用户那句话至少 4 个字，避免"你好""嗯"也触发一次 LLM。
 * 批量写完后统一做一次容量维护（skipCapacity=true），避免每条都淘汰一遍。
 */
const { extractFacts } = require('./memory-judge')
const { writeFactWithJudgement, maintainMemoryCapacity } = require('./memory-write')

/** 全局开关：默认开；设 0 关闭自动抽取 */
const AUTO_EXTRACT_ENABLED = String(process.env.MEMORY_AUTO_EXTRACT ?? '1') !== '0'

/** 触发抽取的最小用户输入长度（小于这个长度基本是寒暄，不值得跑一次 LLM） */
const MIN_INPUT_LEN = 4

/**
 * 指令性文本识别：避免把"任务 Prompt 的格式要求"抽成长期记忆。
 *
 * 背景：客户系统（如招聘初筛）会把整段带格式约束的 Prompt 作为 user message 发来，
 * 自动抽取会把「输出单个 JSON」「每项不超过 40 字」当成用户偏好存进记忆库。
 * 这类一次性任务指令不是稳定事实，注入到后续对话只会污染上下文。
 *
 * 这里用多信号打分而不是单一关键词：命中 2 条以上才判定为结构化 Prompt。
 * 单条命中（例如用户真的说"以后回答不超过 40 字"）仍当作真实偏好保留。
 */
const INSTRUCTION_SIGNALS = [
  /输出\s*(单个|一个)?\s*JSON/i,
  /不要输出|不得输出|禁止输出|只输出/i,
  /不超过\s*\d+\s*字|少于\s*\d+\s*字|最多\s*\d+\s*字/,
  /严格遵守|严格要求|必须遵循|评分权重|输出结构|输出格式/,
  /={3,}[^\n]*={3,}/,                  // ===== 岗位 JD ===== 这类分隔标题
  /```[\s\S]{20,}```/,                  // 代码块
  /(?:^|\n)\s*\d+[.、)]\s[^\n]{4,}/    // 编号列表
]

function instructionSignalCount(text) {
  if (typeof text !== 'string' || !text) return 0
  let n = 0
  for (const re of INSTRUCTION_SIGNALS) {
    if (re.test(text)) n++
    if (n >= 2) return n // 命中 2 条已足够判定，提前退出
  }
  return n
}

/** 是否像一次性任务 Prompt（命中 ≥2 个指令信号） */
function isInstructionLike(text) {
  return instructionSignalCount(text) >= 2
}

/**
 * 提问 / 假设场景识别：这类文本里出现的"我如何如何"是查询条件，不是用户事实。
 *
 * 知识库实测踩坑：问「我入职3年，今年请了10天病假，还能休几天年假？」——
 * 这是拿假设条件算年假，自动抽取却写入了「用户入职现单位3年」「用户今年请了10天病假」，
 * 下一轮模型直接拿这两条假事实推理，越问越错。招聘场景问的是候选人（第三人称），
 * 不会中招；知识库场景用户爱拿自己举例，必须在这里挡住。
 *
 * 判定偏保守：只要是问句（含问号，或第一人称 + 疑问词），或含假设/举例信号，就整轮跳过。
 * 稳定事实用户仍可用 remember 工具或记忆管理接口显式写入，不依赖自动抽取猜。
 */
const HYPOTHETICAL_SIGNALS = [
  /假如|假设|如果|要是|比如说|举个例子|举例来说|例如|以.{0,8}为例|按.{0,8}(来)?算/
]
const QUESTION_WORDS = /多少|多久|几天|几个月|怎么|如何|什么|哪些|哪个|是否|吗|呢|行不行|能不能|可不可以/
function isQueryLike(text) {
  if (typeof text !== 'string' || !text) return false
  for (const re of HYPOTHETICAL_SIGNALS) if (re.test(text)) return true
  if (/[？?]/.test(text)) return true
  // 没打问号但明显是拿自己举例提问："我入职3年…还能休几天年假"
  if (/(我|本人|我们)[^。！？\n]{0,60}/.test(text) && QUESTION_WORDS.test(text)) return true
  return false
}

/**
 * 从消息数组里取"本轮"的用户文本和助手文本。
 *
 * @param {Array<{role:string, content?:any}>} messages
 * @returns {{userText:string, assistantText:string}}
 */
function pickTurnText(messages) {
  if (!Array.isArray(messages) || !messages.length) return { userText: '', assistantText: '' }
  let userText = ''
  let assistantText = ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg) continue
    const content = msg.content
    let text = ''
    if (typeof content === 'string') text = content
    else if (Array.isArray(content)) {
      text = content
        .filter(p => p && p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text)
        .join(' ')
        .trim()
    }
    // 工具结果不算助手正文：它经常是一大段 JSON，抽不出稳定事实还会干扰判定
    if (msg.role === 'assistant' && !assistantText && text && !msg.toolCalls) assistantText = text
    if (msg.role === 'user' && !userText && text) userText = text
    if (userText && assistantText) break
  }
  return { userText, assistantText }
}

/**
 * 抽一轮对话的事实并写库（内部函数，调用方负责 fire-and-forget 与 catch）。
 *
 * 只把"用户说的话"交给 extractFacts：助手的回复是模型自己生成的，
 * 从中抽"事实"等于让模型确认自己的推断，容易把没根据的结论写成记忆
 * （extractFacts 的 prompt 也明确要求"只抽原文里明确表达的信息"）。
 * 助手文本仅作为上下文一起传，帮助理解指代（"她"→具体人名）。
 *
 * @param {string} userId
 * @param {Array} messages 本轮消息（用户 + 助手）
 * @returns {Promise<{extracted:number, saved:number, skipped:boolean}>}
 */
async function autoExtractFromRun(userId, messages) {
  if (!AUTO_EXTRACT_ENABLED || !userId) return { extracted: 0, saved: 0, skipped: true }
  const { userText, assistantText } = pickTurnText(messages)
  if (userText.length < MIN_INPUT_LEN) return { extracted: 0, saved: 0, skipped: true }
  // 结构化任务 Prompt 的格式要求不是稳定事实，跳过抽取（否则会把「输出 JSON」存成记忆）
  if (isInstructionLike(userText)) {
    console.log('[memory-auto] 跳过指令性文本（命中 %d 个信号），不抽取记忆', instructionSignalCount(userText))
    return { extracted: 0, saved: 0, skipped: true, reason: 'instruction-like' }
  }
  // 提问/假设场景里的"我入职3年""我请了10天假"是查询条件，不是稳定事实。
  // 必须在调用 LLM 之前挡住：一旦抽出来写进库，后面每轮注入都会拿假事实推理（知识库场景已实测）。
  if (isQueryLike(userText)) {
    console.log('[memory-auto] 跳过提问/假设场景（描述的是查询条件而非稳定事实），不抽取记忆')
    return { extracted: 0, saved: 0, skipped: true, reason: 'query-like' }
  }

  // 关键区分：【用户说】是唯一可抽取的事实来源；【助手答】仅供理解指代，不可抽事实。
  // 为什么：助手可能幻觉出"宝玉1简历""fe-001"这类听起来合理但纯属编造的内容，
  // 一旦被 extractFacts 当成"用户明确说过"写进记忆库，就会在下一轮注入里被模型当真——
  // 形成幻觉扩散链（详见 memory-auto.js 注释）。
  const material = assistantText
    ? `【用户明确说的（唯一可抽取的事实来源）】\n${userText}\n\n【助手回答（仅供理解指代，不可抽取为事实）】\n${assistantText.slice(0, 800)}`
    : `【用户明确说的（唯一可抽取的事实来源）】\n${userText}`

  try {
    const result = await extractFacts(material)
    if (!result.ok || !result.facts?.length) return { extracted: 0, saved: 0, skipped: false }

    let saved = 0
    const savedIds = []
    // 本批次刚写入的事实：作为后续判定的候选传入。
    // 不传的话，extractFacts 一次抽出的两条同义事实（"偏好简洁"和"不喜欢表格希望简洁"）
    // 会互不看见，各自判 ADD 同时写入——实测确实发生了。
    const justSaved = []
    for (const fact of result.facts) {
      const r = await writeFactWithJudgement(userId, fact.content, {
        source: 'auto-extract',
        skipCapacity: true, // 批量写完后统一维护一次
        extraCandidates: justSaved.slice()
      })
      if (r.ok) {
        saved++
        if (r.id) {
          savedIds.push(r.id)
          justSaved.push({ id: r.id, content: r.content })
        }
      }
    }
    if (saved) await maintainMemoryCapacity(userId, savedIds)
    if (result.facts.length || saved) {
      console.log('[memory-auto] 抽取 %d 条候选，写入 %d 条（user=%s）', result.facts.length, saved, userId)
    }
    return { extracted: result.facts.length, saved, skipped: false }
  } catch (err) {
    // 自动抽取是后台增强，任何失败都不能影响已经结束的对话
    console.warn('[memory-auto] 自动抽取失败（不影响对话）：', err.message)
    return { extracted: 0, saved: 0, skipped: false }
  }
}

/**
 * 在对话收尾处调用，fire-and-forget。
 * 内部已经 catch 所有异常，调用方不用再包 try/catch；
 * 返回的 Promise 故意不 await，让它脱离响应链路后台跑。
 *
 * @param {string} userId
 * @param {Array} messages
 */
function scheduleAutoExtract(userId, messages) {
  if (!AUTO_EXTRACT_ENABLED || !userId) return
  // 复制一份快照：调用方的 messages 数组后续可能被复用/修改
  const snapshot = Array.isArray(messages) ? messages.slice() : []
  setImmediate(() => {
    autoExtractFromRun(userId, snapshot).catch(err => {
      console.warn('[memory-auto] 后台抽取异常：', err.message)
    })
  })
}

module.exports = {
  autoExtractFromRun,
  scheduleAutoExtract,
  pickTurnText,
  isInstructionLike,
  instructionSignalCount,
  isQueryLike,
  AUTO_EXTRACT_ENABLED
}
