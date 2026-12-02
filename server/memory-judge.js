/**
 * memory-judge.js —— 让 LLM 判定"这条新记忆该怎么处理"
 *
 * ===== 为什么必须有这一步（而不是直接靠向量相似度）=====
 * 实测结论（server/eval/probe-memory-embedding.cjs，`npm run eval:probe-memory`）：
 * 用项目自己的 bge-small-zh-v1.5 测"一句话事实"这种极短中文文本，
 *   ① 真同义改写组得分 0.6692 ~ 0.9209
 *   ② 不同事实组     0.6598 ~ 0.8189
 *   ③ 主题相近但事实相反组 0.8090 ~ 0.9322
 * 三组区间交叠，**不存在任何可行阈值**。最扎心的两个数：
 *   「用户周一开会」↔「用户周五开会」= 0.9264（事实相反）
 *   「用户对花生过敏」↔「用户对花生有严重过敏反应」= 0.9209（真同义）
 * 事实相反的那对得分反而更高。
 * 原因：极短中文事实句的相似度由"句式模板 + 主题词"决定，而不是"语义是否等价"。
 * 所以纯向量阈值会误删不同事实——这正是 Mem0 采用"向量粗筛 + LLM 判定"两步法的原因，
 * 那不是过度设计，是必需的。
 *
 * ===== 本模块做什么 =====
 * 一次 LLM 调用同时产出三样东西：
 *   ① 操作（ADD / UPDATE / NOOP）：这条新事实是新增、取代某条旧的，还是根本不用记；
 *   ② 合并后的内容：UPDATE 时要写进库的那句规范化文本（避免"用户喜欢花生"和
 *      "用户喜欢吃花生"两条并存）；
 *   ③ 重要性（0-100）与分类：重要性驱动淘汰策略，分类决定要不要无条件注入。
 *
 * ===== 判定不通过怎么办 =====
 * LLM 调用失败（网络、超时、结构化输出解析不了）时，返回 ok:false，
 * 调用方走"保守降级"：按原来的精确匹配逻辑写入，不做取代、不打分。
 * 记忆写不进去是小事，把已有记忆搞坏是大事——所以失败一律往保守方向退。
 */
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '.env') })

// 与 score-resume.js 同一个理由：用 generateText + Output.object，
// generateObject 在 AI SDK 7 已 deprecated。
const { generateText, Output } = require('ai')
const modelProvider = require('./model-provider') // 模型接入点唯一出口：内网网关（DEEPSEEK_BASE_URL）在这里生效
const { z } = require('zod')

/**
 * 判定用 chat 模型，不用 deepseek-reasoner。
 * 原因同 score-resume.js：结构化输出需要模型稳定返回 JSON，
 * reasoner 对 JSON mode / 工具调用的支持有限，容易拿不到结构。
 * 记忆判定也不需要长链推理。
 */
const MODEL_JUDGE = process.env.MODEL_JUDGE || 'deepseek-chat'

/**
 * 结构化输出 schema。
 *
 * 为什么用 enum 而不是自由文本：操作名如果让模型自由写，
 * 就可能出现 "update"/"Update"/"更新" 三种写法，下游 if 判断全要兼容。
 * enum 让 AI SDK 直接校验，不合 schema 就整次调用失败（而不是悄悄走进未知分支）。
 */
const judgeSchema = z.object({
  operation: z.enum(['ADD', 'UPDATE', 'NOOP']).describe(
    'ADD=新增一条独立事实；UPDATE=这条事实取代了某条旧事实（需要填 targetId）；NOOP=已有记忆已覆盖，无需新增'
  ),
  content: z.string().describe(
    '规范化后的一句话事实，控制在 60 字以内。UPDATE 时是合并后的新表述；NOOP 时为空字符串'
  ),
  targetId: z.number().nullable().describe(
    'UPDATE 时被取代的旧记忆 id（从候选列表的 id 中选）；ADD/NOOP 时为 null'
  ),
  importance: z.number().min(0).max(100).describe(
    '重要性 0-100。100=过敏/身份这类绝对不能丢的事实；80=长期稳定的偏好或约束；50=普通事实；20=一次性临时想法'
  ),
  category: z.enum(['identity', 'constraint', 'preference', 'fact', 'project', 'skill']).describe(
    'identity=用户是谁；constraint=硬约束（过敏、禁忌、必须怎么做）；preference=偏好；fact=一般事实；project=在做的东西；skill=技能'
  ),
  confidence: z.number().min(0).max(1).describe('这条判定本身的置信度'),
  reason: z.string().describe('一句话说明为什么这么判，不要超过 40 字')
})

/** 候选记忆最多喂给 LLM 几条：多了会稀释注意力，也贵 */
const MAX_CANDIDATES = 6

/**
 * 构造判定 prompt。
 *
 * 关键设计：把"只输出判定结果、不输出解释性废话"写进指令，
 * 并且明确给出三个操作的判定标准——尤其是 NOOP，
 * 因为误判成 NOOP（明明是新事实却没记）比误判成 ADD 更隐蔽：
 * ADD 至多多一条冗余记忆，NOOP 是真的丢信息。
 *
 * @param {string} content 新写入的内容
 * @param {Array<object>} candidates 候选旧记忆（含 id 与原文）
 * @returns {string}
 */
function buildPrompt(content, candidates) {
  const candidateText = candidates.length
    ? candidates.map((c, i) => `[${i + 1}] id=${c.id}：${c.content}`).join('\n')
    : '（无）'

  return `你是一个记忆整理器。判断"新记忆"相对于"已有记忆"应该怎么处理。

【新记忆】
${content}

【已有记忆】
${candidateText}

【操作定义】
- ADD：新记忆与已有记忆无关，是一条独立的新事实，直接新增。
- UPDATE：新记忆与某条已有记忆讲的是同一件事，但内容更新了。
  必须把被取代的那条的 id 填进 targetId，并把 content 写成合并后的最新表述。
- NOOP：已有记忆已经完整覆盖了新记忆的内容，不需要存。

【重要规则】
1. 只有"讲的是同一件事"才可能是 UPDATE。同一话题但不同的事实不算。
   例：「用户周一开会」与「用户周五开会」话题相同但事实不同，这是两条 ADD，不是 UPDATE。
2. 措辞不同不代表内容不同，要看新记忆有没有带来新东西：
   - 新记忆只是旧记忆的另一种说法，且没有增加任何信息 → NOOP（旧的已经完整覆盖）。
   - 新记忆修正了旧记忆的事实（旧：「用户在北京工作」，新：「用户现在在上海工作」）
     或补充了旧记忆没有的信息（旧：「用户叫小明」，新：「用户叫小明，用 TypeScript 写代码」）
     → UPDATE，targetId 指向旧记忆，content 写合并后的完整表述。
3. 判断 NOOP 前先确认已有记忆真的覆盖了全部信息，缺任何一点信息都应该 ADD 或 UPDATE。
4. importance：绝对不能丢的事实（过敏、身份、硬约束）给 80-100；
   长期稳定的偏好给 70-85；普通事实给 40-60；一次性临时想法给 0-30。
5. category 按语义归类：identity/constraint/preference/fact/project/skill。
   过敏、忌口、必须用某技术栈这类要反复遵守的硬约束，归 constraint（这类永远会被无条件注入）。
6. content 写成一句规范的话，统一以"用户"作主语（不要写"我""用户表示"这类前缀），
   结尾不加句号，不超过 60 字。
7. 只输出结构化结果，不要输出额外解释。

【示例】
新记忆：用户对花生过敏
已有记忆：[1] id=5：用户对海鲜过敏
→ operation=ADD（讲的是不同过敏源，不是同一件事）

新记忆：用户的名字是小明
已有记忆：[1] id=7：用户叫小明
→ operation=NOOP（已完整覆盖，没有新信息）

新记忆：用户叫小明，用 TypeScript 写代码
已有记忆：[1] id=7：用户叫小明
→ operation=UPDATE, targetId=7, content=用户叫小明，用 TypeScript 写代码

新记忆：用户现在在上海工作
已有记忆：[1] id=9：用户在北京工作
→ operation=UPDATE, targetId=9, content=用户现在在上海工作`
}

/**
 * 判定一条新记忆该如何处理。
 *
 * @param {string} content 新记忆内容
 * @param {Array<{id:number, content:string}>} candidates 候选旧记忆（通常是向量粗筛的结果）
 * @returns {Promise<{ok:boolean, operation?:string, content?:string, targetId?:number|null,
 *                    importance?:number, category?:string, confidence?:number, reason?:string,
 *                    error?:string}>}
 *          ok=false 表示 LLM 不可用，调用方应走保守降级
 */
async function judgeMemory(content, candidates = []) {
  const text = String(content || '').trim()
  if (!text) return { ok: false, error: 'empty content' }

  const list = (candidates || []).slice(0, MAX_CANDIDATES)
  try {
    const { output } = await generateText({
      model: modelProvider.createProvider(process.env.DEEPSEEK_API_KEY)(MODEL_JUDGE),
      output: Output.object({ schema: judgeSchema }),
      prompt: buildPrompt(text, list),
      temperature: 0 // 记忆判定要可复现：同一条记忆判两次结果必须一致
    })

    // 防御性归一：模型偶尔会给出 schema 之外的空串/null，这里统一兜住
    const operation = ['ADD', 'UPDATE', 'NOOP'].includes(output.operation) ? output.operation : 'ADD'
    const targetId = operation === 'UPDATE' && Number.isFinite(output.targetId)
      ? Number(output.targetId)
      : null

    return {
      ok: true,
      operation,
      content: String(output.content || '').trim() || text,
      targetId,
      importance: Math.max(0, Math.min(100, Math.round(output.importance ?? 50))),
      category: output.category || 'fact',
      confidence: Math.max(0, Math.min(1, Number(output.confidence ?? 0.8))),
      reason: String(output.reason || '').slice(0, 80)
    }
  } catch (err) {
    // 判定失败不是致命错误：调用方会退回"精确匹配 + 默认重要性 50"的保守写入
    console.warn(`[memory-judge] 判定失败，降级为保守写入：${err.message}`)
    return { ok: false, error: err.message }
  }
}

/**
 * 把一段对话抽取成候选事实。
 *
 * 为什么需要单独抽：remember 工具收到的"内容"可能是模型随手写的一句话，
 * 也可能是一整段复述。抽取的作用是把"值得长期记的"从"随口一提的"里分出来，
 * 避免把"我现在打开了个网页"这种临时信息写进长期记忆。
 *
 * @param {string} text 对话内容
 * @returns {Promise<{ok:boolean, facts?:Array<{content:string, importance:number, category:string}>, error?:string}>}
 */
async function extractFacts(text) {
  const input = String(text || '').trim()
  if (!input) return { ok: false, error: 'empty text' }

  const extractSchema = z.object({
    facts: z.array(z.object({
      content: z.string().describe('一句话事实，60 字以内'),
      importance: z.number().min(0).max(100),
      category: z.enum(['identity', 'constraint', 'preference', 'fact', 'project', 'skill'])
    })).describe('值得长期记住的事实列表，没有就返回空数组')
  })

  try {
    const { output } = await generateText({
      model: modelProvider.createProvider(process.env.DEEPSEEK_API_KEY)(MODEL_JUDGE),
      output: Output.object({ schema: extractSchema }),
      prompt: `从下面这段内容里抽取"值得长期记住的事实"。

【内容】
${input}

【规则】
1. 只从【用户明确说的（唯一可抽取的事实来源）】部分抽。
2. 绝不要从【助手回答（仅供理解指代，不可抽取为事实）】部分抽——助手可能幻觉出听起来合理但纯属编造的内容（比如编造不存在的项目名、文件名），抽进去会污染长期记忆。
3. 只抽稳定的、跨会话仍然成立的事实（身份、硬约束、长期偏好、正在做的项目、技能）。
4. 不要抽临时状态（"我现在在开会""稍后回复你""打开了一个网页"）。
5. 不要抽你自己推出来的结论，只抽原文里明确表达的信息。
6. 每条写成一句独立的话，统一以"用户"作主语（原文是"我叫张三"要改写成"用户叫张三"），
   结尾不加句号，不超过 60 字。
7. 没有值得记的就返回空数组。最多 5 条。`,
      temperature: 0
    })

    const facts = (output.facts || [])
      .map(f => ({
        content: String(f.content || '').trim(),
        importance: Math.max(0, Math.min(100, Math.round(f.importance ?? 50))),
        category: f.category || 'fact'
      }))
      .filter(f => f.content)
    return { ok: true, facts }
  } catch (err) {
    console.warn(`[memory-judge] 事实抽取失败：${err.message}`)
    return { ok: false, error: err.message }
  }
}

module.exports = {
  judgeMemory,
  extractFacts,
  buildPrompt, // 导出给单测：断言 prompt 里确实带了三条关键规则
  judgeSchema, // 导出给评测脚本
  MAX_CANDIDATES,
  modelId: MODEL_JUDGE
}
