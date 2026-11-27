/**
 * memory-write.js —— 记忆写入的统一链路（LLM 判定 → 落库 → 补向量 → 容量维护）
 *
 * ===== 为什么要单独成文件 =====
 * 原来这条链路写在 index.js 的 remember 工具里。现在自动抽取（extractFacts）也要写记忆，
 * 如果各写一份，两边很快就会分叉：一个加了软取代、另一个没加；一个做了容量保护、
 * 另一个把刚写的记忆淘汰掉。所以把"怎么写一条记忆"收敛到这里，
 * remember 工具和自动抽取都调用同一个函数，行为天然一致。
 *
 * ===== 判定为什么不能省 =====
 * extractFacts 只负责"从对话里挑候选事实"，它不知道库里已经有什么。
 * 直接 addMemory 会造成同一件事被反复抽成新记忆，很快撑爆 MEMORY_CAP=50。
 * 所以每条候选都必须过 judgeMemory（ADD / UPDATE / NOOP），
 * 由 LLM 决定是新增、取代旧记忆、还是已有覆盖直接丢弃。
 */
const {
  addMemory, listMemories, getMemory, supersedeMemory,
  evictMemories, pruneSuperseded, MEMORY_CAP
} = require('./memory-store')
const {
  findSimilarMemories, indexMemory, deleteMemoryVector, deleteMemoryVectors
} = require('./memory-vector')
const { judgeMemory } = require('./memory-judge')

/**
 * 容量维护：超上限淘汰 + 清理过期的软取代历史。
 *
 * 为什么挂在写入路径上而不是定时任务：写入是低频事件，挂在写入时
 * "超过上限"最多存活一个写入周期；单机加定时器反而多一个故障点。
 * 失败一律吞掉：维护是锦上添花，把已有记忆搞坏才是大问题。
 *
 * @param {string} uid
 * @param {number[]} [protectIds] 本次刚写入的 id，防止"刚记住就丢"
 */
async function maintainMemoryCapacity(uid, protectIds = []) {
  if (!uid) return
  try {
    const { evicted } = evictMemories(uid, MEMORY_CAP, protectIds)
    if (evicted && evicted.length) {
      // 淘汰的记忆必须同步移出向量索引，否则检索还会召回一条正文已不在库的记忆，
      // LLM 判定时拿到"查无实据"的候选可能误判成 NOOP 而漏写新事实。
      await deleteMemoryVectors(uid, evicted)
      console.log('[memory] 容量淘汰：删除 %d 条低分记忆（上限 %d）', evicted.length, MEMORY_CAP)
    }
    const pruned = pruneSuperseded(uid)
    if (pruned) console.log('[memory] 清理软取代历史 %d 条', pruned)
  } catch (err) {
    console.warn('[memory] 容量维护失败（不影响写入）：', err.message)
  }
}

/**
 * 写一条事实：精确去重 → 向量粗筛候选 → LLM 判定 → 落库/软取代 → 补向量 → 容量维护。
 *
 * 精确去重这道快路径不能省：模型（和抽取器）经常原样复述同一条事实，
 * 完全一样的字符串不需要调 LLM 就能判重，省一次往返，也降低判定模型的波动。
 *
 * 判定失败时保守降级为直接写入，不取代、不打分——
 * 记忆写不进去是小问题，把已有记忆搞坏是大问题。
 *
 * @param {string} userId
 * @param {string} fact 一句话事实
 * @param {{source?:string, skipCapacity?:boolean, extraCandidates?:Array<{id:number, content:string}>}} [options]
 *        source 只用于日志区分（tool / auto-extract）；
 *        skipCapacity 批量写入时由调用方最后统一做一次容量维护；
 *        extraCandidates 本批次刚写入的事实——批量抽取时，后一条必须能看见前一条，
 *        否则"偏好简洁"和"不喜欢表格希望简洁"会被当成两条独立事实同时写入。
 * @returns {Promise<{ok:boolean, operation?:string, content?:string, id?:number, message:string}>}
 */
async function writeFactWithJudgement(userId, fact, options = {}) {
  const source = options.source || 'tool'
  const text = String(fact || '').trim()
  if (!userId || !text) return { ok: false, operation: 'SKIP', message: '' }

  // ① 精确去重快路径
  const existing = listMemories(userId).find(m => m.content === text)
  if (existing) {
    return { ok: false, operation: 'NOOP', content: existing.content, message: `这条记忆已经存在，无需重复保存：${existing.content}` }
  }

  // ② 向量粗筛候选：只缩小 LLM 要看的集子，不做重复判定。
  // 实测（eval/probe-memory-embedding.cjs）极短中文事实句的相似度不存在可行阈值：
  // "周一开会"↔"周五开会" 0.9264 比真同义对 0.9209 还高，所以最终判定必须交给 LLM。
  let candidates = []
  try {
    const hits = await findSimilarMemories(userId, text, 5)
    const idSet = new Set(hits.map(h => h.memoryId))
    candidates = listMemories(userId).filter(m => idSet.has(m.id)).map(m => ({ id: m.id, content: m.content }))
  } catch (err) {
    console.warn('[memory] 向量粗筛失败，跳过：', err.message)
  }
  // 把调用方显式传入的候选并进来（批量抽取时本批次刚写入的事实）。
  // 注意顺序：extraCandidates 放前面，让判定模型先看到最相关的新事实。
  if (options.extraCandidates?.length) {
    const seen = new Set(candidates.map(c => c.id))
    candidates = [
      ...options.extraCandidates.filter(c => !seen.has(c.id)),
      ...candidates
    ].slice(0, 8) // 与 judgeMemory 的 MAX_CANDIDATES 保持一致，别把提示词撑大
  }

  // ③ LLM 判定
  const judged = await judgeMemory(text, candidates)
  if (!judged.ok) {
    const { saved, content, id } = addMemory(userId, text)
    console.log('[memory] %s（降级写入）: %s', source, saved ? '已保存' : '已存在')
    if (saved && !options.skipCapacity) await maintainMemoryCapacity(userId, id ? [id] : [])
    return {
      ok: saved,
      operation: 'ADD',
      content,
      id,
      message: saved
        ? `已记住：${content}（以后所有会话都有效）`
        : `这条记忆已经存在，无需重复保存：${content}`
    }
  }

  if (judged.operation === 'NOOP') {
    console.log('[memory] %s: 判定为已覆盖 %j', source, text)
    return { ok: false, operation: 'NOOP', content: text, message: '已有记忆已覆盖这条信息，无需重复保存。' }
  }

  // ④ 落库。UPDATE 时先记住旧内容，等新记忆拿到 id 再做软取代。
  let superseded = null
  if (judged.operation === 'UPDATE' && judged.targetId) {
    const old = getMemory(userId, judged.targetId)
    if (old) superseded = old.content
  }

  const { saved, content, id } = addMemory(userId, judged.content, {
    importance: judged.importance,
    confidence: judged.confidence,
    category: judged.category
  })
  if (!saved) {
    return { ok: false, operation: 'NOOP', content, message: `这条记忆已经存在，无需重复保存：${content}` }
  }

  if (superseded !== null && judged.targetId) {
    const ok = supersedeMemory(userId, judged.targetId, id)
    console.log('[memory] 软取代旧记忆:', ok ? '已标记' : '未匹配', JSON.stringify(superseded))
    // 被取代的旧记忆不再注入，留在索引里会白占召回位并给判定喂一条已推翻的事实
    if (ok) deleteMemoryVector(userId, judged.targetId).catch(() => {})
  }

  // ⑤ 补向量索引（失败不影响记忆本身，只是检索会漏召回）
  if (id) {
    indexMemory(userId, { id, content, category: judged.category, importance: judged.importance })
      .catch(err => console.warn('[memory] 向量索引写入失败：', err.message))
  }

  // ⑥ 容量维护放在最后：先确保新记忆与向量都落位，再做可能删记录的维护动作。
  if (!options.skipCapacity) await maintainMemoryCapacity(userId, id ? [id] : [])

  const parts = [`已记住：${content}（以后所有会话都有效）`]
  if (superseded !== null) parts.push(`已取代旧记忆「${superseded}」，旧记忆不再注入。`)
  console.log('[memory] %s: %s %j', source, judged.operation, content)
  return { ok: true, operation: judged.operation, content, id, message: parts.join(' ') }
}

module.exports = {
  writeFactWithJudgement,
  maintainMemoryCapacity
}
