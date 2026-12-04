/**
 * memory-context.js —— 决定"这一轮注入哪些记忆"
 *
 * ===== 为什么要从 chat-core 里拆出来 =====
 * 原来记忆是"全量注入"：listMemories 拿到的全部 50 条直接拼进 system。
 * 代价有两个：
 *   ① 每轮都付注入成本，且与当前问题无关的记忆占着模型的注意力；
 *   ② 注入条数上去了，"哪条才是真正相关的"全靠模型自己在 50 条里找。
 * 改成"核心记忆全量 + 一般记忆按需检索"后，判断哪条相关需要向量检索，
 * 而向量检索是异步的（embedding 要跑模型）。
 *
 * 而 chat-core.js 的 prepareChatStream 必须保持**同步**——它是整个项目最容易被改坏
 * 的一处（await 掉 streamText 就会让流式失效）。所以异步部分独立成这个模块，
 * 由路由层先 await 出结果，再作为参数传进去。chat-core 的同步契约完全不动。
 *
 * ===== 分层规则 =====
 *   核心记忆（identity / constraint / importance ≥ 80）→ 无条件全量注入。
 *     理由：身份（我是谁）和硬约束（对什么过敏）属于"不问也要知道"的信息。
 *     用户问"帮我写个快速排序"时，"用户对花生过敏"根本不在检索 top-K 里，
 *     但这条恰恰是最不能丢的。
 *   一般记忆（preference / fact / project / skill）→ 按当前问题做向量检索，
 *     取相关度最高的若干条。
 *
 * ===== 检索不到怎么办 =====
 * 降级到"按加权分（重要性 × 衰减）取前 N 条"，而不是什么都不注入。
 * 原因：向量索引可能还没建好（新功能上线后老数据没有向量），
 * 或者本轮问题跟任何记忆都不相关。这两种情况下"按分数取前几条"，
 * 至少保证"用户是谁""对什么过敏"这类信息不丢。
 *
 * ===== 衰减在这里生效 =====
 * 检索给出的是"语义相关度"，但一条一年前用过、半年没碰的偏好，
 * 和昨天刚确认过的偏好，语义相关度可能一样高。
 * 所以最终排序用「向量相关度 × 衰减系数」——这正是 Mem0 把 decay 当"检索时重排"
 * 而不是"删除依据"的原因。
 */
const { listActiveMemories, isCoreMemory, memoryScore, touchMemories } = require('./memory-store')
const { searchMemories } = require('./memory-vector')

/** 一般记忆注入条数：太多会挤占注意力，太少会漏掉相关事实 */
const RETRIEVE_K = Number(process.env.MEMORY_RETRIEVE_K || 8)

/** 向量召回池大小：召回得比最终注入多，才能在重排后挑到更好的 */
const RETRIEVE_POOL = Math.max(RETRIEVE_K * 2, 12)

// ===========================================================================
// query 意图路由：决定这一轮要不要开 BM25 分支
// ===========================================================================
// 为什么要路由而不是无脑全开：记忆语料只有约 50 条短句，BM25 的 tf 恒为 1、
// idf 区分度低，对"我昨天吃的什么"这类纯语义问句收益很小，甚至会用
// "的""了"这种 bigram 噪声挤掉向量召回的相关记忆。
// 但对外文/数字标识符（工号、合同号、微信号、订单号），向量会把编号糊掉，
// BM25 的高 idf 罕见 token 是唯一能精确命中的路。所以按 query 特征分流。

/**
 * 判断 query 里有没有"精确标识符"信号。
 * 命中条件：独立的字母数字串（含 - _ . 连接），长度 ≥ 3，
 * 或中文里夹着的编号（如 A10086、HT-2026-001、gpt-4o）。
 * 纯中文问句不命中 → 只走向量，避免 BM25 噪声。
 *
 * @param {string} query
 * @returns {boolean}
 */
function hasExactTokenSignal(query) {
  const text = String(query || '')
  // 至少 3 位字母/数字（允许中间用 - _ . 连接），覆盖 A10086 / HT-2026-001 / gpt-4o
  return /[a-z0-9][a-z0-9._-]{2,}/i.test(text)
}

/**
 * BM25 分支的全局开关，便于整体回滚或做 A/B。
 * 取值：0=全关（退化为纯向量）；1=按意图路由（默认）；2=对所有 query 强制开。
 */
const BM25_ROUTE_MODE = Number(process.env.MEMORY_BM25_ROUTE ?? 1)

/**
 * 按 query 决定是否启用 BM25，纯函数便于单测。
 * @param {string} query
 * @returns {boolean}
 */
function shouldUseBm25(query) {
  if (BM25_ROUTE_MODE === 0) return false
  if (BM25_ROUTE_MODE === 2) return true
  return hasExactTokenSignal(query)
}

/**
 * 从消息列表里取最后一条 user 消息的纯文本，用作检索 query。
 *
 * 为什么要取"纯文本"：content 可能是 parts 数组（带图片 part），
 * 直接 String() 会得到 "[object Object]" 这种噪声，污染检索。
 *
 * @param {Array<{role:string, content?:any}>} messages
 * @returns {string} 检索 query，取不到返回空串
 */
function lastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]
    if (!msg || msg.role !== 'user') continue
    const content = msg.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) {
      return content
        .filter(p => p && p.type === 'text' && typeof p.text === 'string')
        .map(p => p.text)
        .join(' ')
        .trim()
    }
    return ''
  }
  return ''
}

/**
 * 把一批记忆渲染成注入模型的文本。
 *
 * ===== 为什么必须带 id =====
 * 原来的注入只有序号和内容，模型要删一条记忆必须逐字复述原文——
 * 措辞差一个字就删不掉（这是原来最实际的操作缺口）。
 * 现在每条带 [id=N]，模型可以直接按 id 删。
 *
 * @param {Array<object>} memories
 * @param {string} title 小节标题
 * @returns {string}
 */
function renderMemories(memories, title) {
  const list = memories
    .map(m => {
      const date = new Date(m.createdAt).toLocaleDateString('zh-CN')
      // 最近使用日期也标出来：模型判断"哪条更新"时，除了写入时间还要看最近有没有被用过
      const used = m.lastUsedAt ? `，最近使用 ${new Date(m.lastUsedAt).toLocaleDateString('zh-CN')}` : ''
      return `${m.id}. [id=${m.id}]（记录于 ${date}${used}）${m.content}`
    })
    .join('\n')
  return `${title}\n${list}`
}

/**
 * 构建本轮要注入的记忆上下文。
 *
 * @param {string} userId
 * @param {string} [query] 检索 query，一般是用户当前这句话
 * @param {Array} [messages] 原始消息列表；不传 query 时用它自动取最后一条 user 文本
 * @returns {Promise<{prompt:string, injectedIds:number[], stats:object}>}
 */
async function buildMemoryContext(userId, query, messages) {
  const empty = { prompt: '', injectedIds: [], stats: { total: 0, core: 0, retrieved: 0, degraded: false, bm25: false } }
  if (!userId) return empty

  const all = listActiveMemories(userId)
  if (!all.length) return empty

  const core = all.filter(isCoreMemory)
  const general = all.filter(m => !isCoreMemory(m))

  const q = String(query || lastUserText(messages) || '').trim()
  let selected = []
  let degraded = false
  const useBm25 = shouldUseBm25(q)

  if (general.length) {
    if (q) {
      try {
        const hits = await searchMemories(userId, q, RETRIEVE_POOL, { useBm25 })
        const byId = new Map(general.map(m => [m.id, m]))
        // 重排：向量相关度 × 衰减系数。
        // 只用向量分会忽略"多久没用了"——一条一年前的偏好和昨天刚确认的偏好
        // 语义相关度可能一样高，但可信度差很多。
        selected = hits
          .map(h => {
            const m = byId.get(h.memoryId)
            if (!m) return null
            return { memory: m, score: h.score * decayOf(m) }
          })
          .filter(Boolean)
          .sort((a, b) => b.score - a.score)
          .slice(0, RETRIEVE_K)
          .map(x => x.memory)
      } catch (err) {
        console.warn('[memory-context] 向量检索失败，降级到按分选取：', err.message)
      }
    }
    // 检索没召回（或检索失败）→ 降级：按加权分取前 N 条，保证核心信息不丢
    if (!selected.length) {
      degraded = general.length > 0
      selected = [...general]
        .sort((a, b) => memoryScore(b) - memoryScore(a))
        .slice(0, RETRIEVE_K)
    }
  }

  const injected = [...core, ...selected]
  if (!injected.length) return empty

  // 给被注入的记忆盖章：last_used_at + access_count。
  // 这是衰减系数的唯一数据来源——不盖章的话，"最近用过"永远是 0，
  // 衰减就退化成了"最近创建的"，跟没做衰减一样。
  try {
    touchMemories(userId, injected.map(m => m.id))
  } catch (err) {
    console.warn('[memory-context] 更新记忆使用时间失败：', err.message)
  }

  const sections = []
  if (core.length) sections.push(renderMemories(core, '【必须遵守的核心事实（无条件生效）】'))
  if (selected.length) {
    sections.push(renderMemories(selected, degraded
      ? '【其他已记住的事实（按重要性选取）】'
      : '【与当前问题相关的其他记忆】'))
  }

  const prompt = `以下是系统长期记住的、关于这位用户的稳定事实（跨会话有效）：\n\n${sections.join('\n\n')}\n\n使用规则：
1. 回答时自然运用这些事实（比如用用户的称呼），但不要生硬复述"系统记忆里写着"。
2. 这些事实与对话中的新信息冲突时，以对话中的新信息为准。
3. 如果对话中出现了与记忆矛盾的新偏好或新事实（例如记忆里"喜欢吃花生"、用户现在说"喜欢吃坚果"），直接调用 remember 保存新的——系统会自动把旧记忆标记为"已被取代"并停止注入，不需要你手动先删。
4. 每条记忆后面的 [id=N] 是它的唯一编号。如果用户明确要求忘掉某条记忆，调用 forget 时带上这个 id，比复述原文更可靠。`

  return {
    prompt,
    injectedIds: injected.map(m => m.id),
    stats: {
      total: injected.length,
      available: all.length,
      core: core.length,
      retrieved: selected.length,
      degraded,
      bm25: useBm25 // 本轮是否启用了 BM25 分支，前端/日志可观测
    }
  }
}

/**
 * 取衰减系数（转发 memory-store 的实现，避免这里再 require 一遍导致循环依赖）。
 * @param {object} memory
 * @returns {number}
 */
function decayOf(memory) {
  // 延迟 require：memory-store 不依赖本模块，但集中在这里更清晰
  const { decayFactor } = require('./memory-store')
  return decayFactor(memory)
}

module.exports = {
  buildMemoryContext,
  lastUserText,
  renderMemories,
  RETRIEVE_K,
  shouldUseBm25,
  hasExactTokenSignal
}
