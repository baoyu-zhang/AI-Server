/**
 * memory-vector.js —— 记忆的向量索引（检索侧）
 *
 * ===== 为什么必须独立于文档索引 =====
 * rag-vector.js 里的知识库索引用的是 BM25 + 向量的混合检索，BM25 靠"词在整个语料里的
 * 出现频次（df/idf）"打分。如果把记忆写进同一个索引，"用户""叫""小明"这类高频词
 * 的 df 会被几十条记忆抬高，文档片段的关键词打分被整体压低——这是典型的
 * "静默失效"：不报错，但知识库检索质量下降，而且很难归因。
 * 所以记忆用**自己的索引目录**（PATHS.MEMORY_INDEX_DIR），两套倒排统计互不干扰。
 *
 * ===== 这个文件不做什么 =====
 * 它只管"向量 → 候选"。判断一条新记忆和候选是否重复、是否冲突，是 LLM 的活
 * （见 memory-judge.js）。原因是实测（eval/probe-memory-embedding.cjs）证明：
 * 极短中文事实句的向量相似度无法用单一阈值区分"同义"和"事实相反"——
 * "用户周一开会"↔"用户周五开会"得分 0.9264，比真同义对还高。
 * 所以向量只做粗筛，最终判定必须交给 LLM。
 *
 * ===== 一致性 =====
 * SQLite 是唯一事实来源。向量索引是**可重建的缓存**：
 *   - 写入时 SQLite 先落库（同步、立即生效），向量索引随后异步补齐；
 *   - 索引写失败不影响主流程（记忆照样能用，只是检索退化成"只注入核心记忆"）；
 *   - reconcileIndex() 负责对账，把两边拉回一致。
 *
 * ===== 为什么所有索引操作都要排队（并发安全）=====
 * vectra 的 LocalIndex **没有任何并发保护**，实测踩过两个坑：
 *   ① 写盘用的是 fs.writeFile，不是"写临时文件 + rename"的原子替换。
 *      两个写操作重叠时两次写入会交错 → index.json 内容混杂 →
 *      JSON.parse 抛 "Unexpected non-whitespace character after JSON"，索引文件直接损坏。
 *   ② 它用实例字段 this._update 表示"当前正在进行的更新"，endUpdate() 会把它清空。
 *      并发时一个写操作清空后，另一个继续操作 this._update.items → TypeError。
 * 这两个都不是"理论风险"：第 10 组端到端用例用 Promise.all 批量删除时当场复现了 ①，
 * 索引文件损坏后连 reconcileIndex 都读不出来（它也要读索引）。
 *
 * 结论：同一个索引实例上的所有操作（读写都算）必须串行执行。
 * 代价可接受——记忆上限 MEMORY_CAP=50 条/用户，写是低频事件，读每轮对话一次，
 * 而 embedding 计算（真正耗时的那部分）放在锁外，不占用队列。
 *
 * ===== 为什么加 BM25 混合检索（v2）=====
 * 纯向量对"语义相近"的事实用得很好，但对**精确标识符**无能为力：
 * "工号 A10086""合同编号 HT-2026-001""微信号 zhangsan_88"这类信息的向量
 * 会把编号糊掉，语义检索召回不到。BM25 靠罕见 token 的高 idf 正好兜住这一类。
 * 但两套算法各有盲区（BM25 对同义改写完全无效），所以最终用 RRF 融合两路排名。
 *
 * 关键约束：**BM25 的 df/idf 统计必须独立于文档索引**。
 * 记忆短句里"用户""叫"这类高频词会污染文档的关键词权重（静默失效）。
 * 所以这里的倒排表是记忆专用的，数据源也从 user_memory 取，不碰 rag-vector 的缓存。
 * 唯一复用的是 tokenize（中文 bigram 分词）——它是无状态的纯函数，复用没有污染风险。
 */
const { LocalIndex } = require('vectra')
const { PATHS } = require('./paths')
const { listActiveMemories } = require('./memory-store')

// 复用知识库那套 embedding（同一个模型 bge-small-zh-v1.5，同一份模型缓存）。
// 不再单独加载第二个模型：进程里多一个 transformers pipeline 意味着多几百 MB 内存。
// tokenize 同样复用（纯函数，无状态），但 BM25 统计表是memory专用，见下方 getMemoryBm25Index。
const { getEmbedding, tokenize } = require('./rag-vector')
// 离线模式：bm25-only 时跳过向量检索路，只用 SQLite 构建的 BM25 倒排。
// 与 rag-vector 共用同一份判定（是否找到本地模型权重），行为一致。
const local = require('./embedding-local')

const index = new LocalIndex(PATHS.MEMORY_INDEX_DIR)

// ===========================================================================
// 记忆专用 BM25 参数（与文档侧同值，但统计表互相隔离）
// ===========================================================================
const BM25_K1 = 1.2
const BM25_B = 0.75
const RRF_K = 60

/**
 * 混合检索开关。默认开，可通过环境变量整体关掉做 A/B 或回滚。
 * 关掉时 searchMemories 退回原纯向量路径，行为与 v1 完全一致。
 */
const HYBRID_ENABLED = String(process.env.MEMORY_HYBRID_SEARCH ?? '1') !== '0'

/**
 * 记忆 BM25 倒排缓存。
 *
 * 为什么按 userId 分缓存：df/idf 是"语料内"统计，每个用户只有自己的 50 条记忆。
 * 若把所有用户的记忆混算 df，A 用户的偏好词会影响 B 用户的打分——和跨租户串数据同理。
 *
 * 为什么需要 pending：多个请求同时进来时只允许一个在构建，其余等同一个 Promise，
 * 避免重复扫库（同步 SQLite 读 50 条很便宜，但没必要做多次）。
 */
let memoryBm25Cache = null
let memoryBm25Pending = null

/** 索引变化（新增/删除/取代/淘汰/对账）后必须调用，否则会一直拿旧语料打分 */
function invalidateMemoryBm25() {
  memoryBm25Cache = null
  // pending 不清：正在构建的 Promise 读的是触发失效那一刻之后的库状态，
  // 让它自然完成即可；清掉反而会让后到的请求拿旧 Promise 的结果。
}

/**
 * 构建（或复用）记忆专用 BM25 倒排索引。
 * 数据源是 SQLite 的**有效记忆**（与向量索引对账口径一致），不是向量索引条目——
 * 这样即使向量索引暂时缺失，BM25 一路仍然可用。
 * @param {string} userId
 * @returns {Promise<{userId:string, docs:Array, df:Map<string,number>, avgdl:number}>}
 */
function getMemoryBm25Index(userId) {
  if (memoryBm25Cache && memoryBm25Cache.userId === userId) return Promise.resolve(memoryBm25Cache)
  if (!memoryBm25Pending || memoryBm25Pending.userId !== userId) {
    const targetUserId = userId
    const task = (async () => {
      const memories = listActiveMemories(targetUserId)
      const docs = []
      const df = new Map()
      let totalLen = 0
      for (const m of memories) {
        const content = String(m.content || '')
        if (!content) continue
        const tokens = tokenize(content)
        if (!tokens.length) continue
        const tf = new Map()
        for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1)
        docs.push({ id: m.id, tf, len: tokens.length, content })
        totalLen += tokens.length
        for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1)
      }
      const result = {
        userId: targetUserId,
        docs,
        df,
        avgdl: docs.length ? totalLen / docs.length : 0
      }
      memoryBm25Cache = result
      return result
    })().finally(() => { memoryBm25Pending = null })
    // 把 userId 挂到 Promise 上，便于区分"正在为谁构建"
    task.userId = targetUserId
    memoryBm25Pending = task
  }
  return memoryBm25Pending
}

/**
 * 记忆 BM25 Okapi 打分。与 rag-vector 的 bm25Search 同算法，但数据结构和过滤都是记忆专用的。
 * @param {{docs:Array, df:Map<string,number>, avgdl:number}} bm25Index
 * @param {string} query
 * @param {number} topK
 * @returns {Array<{id:number, score:number, content:string}>}
 */
function memoryBm25Search(bm25Index, query, topK) {
  const queryTokens = tokenize(query)
  if (!queryTokens.length || !bm25Index.docs.length) return []
  const { docs, df, avgdl } = bm25Index
  const total = docs.length
  const scored = []
  for (const doc of docs) {
    let score = 0
    for (const token of queryTokens) {
      const tf = doc.tf.get(token)
      if (!tf) continue
      const n = df.get(token) || 0
      const idf = Math.log(1 + (total - n + 0.5) / (n + 0.5))
      const saturated = (tf * (BM25_K1 + 1)) / (tf + BM25_K1 * (1 - BM25_B + BM25_B * doc.len / (avgdl || 1)))
      score += idf * saturated
    }
    if (score > 0) scored.push({ id: doc.id, score, content: doc.content })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, topK)
}

/**
 * RRF 融合：用记忆 id 聚合同一条在两路的排名，累加 score = Σ 1/(K + rank)。
 * 与文档侧同算法：保留 denseRank / bm25Rank 供排查，分数按理论满分归一化到 0~1，
 * 这样 memory-context 里 `score * decay` 的重排逻辑不用改。
 * @param {Array<{memoryId:number}>} denseHits
 * @param {Array<{id:number}>} keywordHits
 * @param {number} topK
 */
function fuseMemoryRRF(denseHits, keywordHits, topK) {
  const fused = new Map()
  const merge = (hits, idOf, rankField) => {
    hits.forEach((hit, index) => {
      const id = idOf(hit)
      const rank = index + 1
      const current = fused.get(id) || { memoryId: id, score: 0, denseRank: 0, bm25Rank: 0 }
      current.score += 1 / (RRF_K + rank)
      current[rankField] = rank
      fused.set(id, current)
    })
  }
  merge(denseHits, h => h.memoryId, 'denseRank')
  merge(keywordHits, h => h.id, 'bm25Rank')
  const maxRrf = 2 / (RRF_K + 1)
  return [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
    .map(item => ({ ...item, score: Number((item.score / maxRrf).toFixed(4)) }))
}

// ===========================================================================
// 串行队列：把对索引实例的所有操作排成一条链
// ===========================================================================
// 为什么锁覆盖读操作：loadIndexData() 在内存里没有数据时会去读 index.json，
// 而写操作此刻可能正写到一半（fs.writeFile 不是原子替换），读到半截文件就是解析失败。
//
// 队列实现已抽到 index-serializer.js 供 rag-vector 复用（两个实例各持一把锁）。
// 自愈次数 rebuildCount 也一并搬过去，语义不变：索引损坏时 ensureIndexHealthy 自动重建，
// 功能恢复了，但「损坏」这件事说明有并发写没被挡住，必须可观测而不是被自愈藏起来。
const { createIndexSerializer } = require('./index-serializer')
const indexSerializer = createIndexSerializer('memory-vector')
const serializeIndexOp = indexSerializer.serialize

/** 记忆在向量库里的条目 id：用 SQLite 主键，前缀避免与文档条目语义混淆 */
function memoryItemId(userId, memoryId) {
  return `mem:${userId}:${memoryId}`
}

/**
 * 索引体检：索引文件损坏时自动重建。
 *
 * 为什么需要自愈：索引是缓存，SQLite 才是事实来源，所以"索引坏了"完全可以自动修。
 * 但不修的话故障会**永久存在**——检索一直失败，而 reconcileIndex 也要读索引，
 * 读不了就补建不了，形成"越修越坏"的死锁。
 *
 * ===== "还没创建"不等于"损坏" =====
 * listItems() 在索引目录不存在时会抛 "Index does not exist"。
 * 如果把它当成损坏来处理，就会：把正常的新建流程判成损坏 → 删目录重建 →
 * 自愈计数 +1 → 监控上出现"损坏"假警报，测试也会误报。
 * 所以先问 isIndexCreated()，不存在就正常创建，只有真正的解析失败才算损坏。
 *
 * @returns {Promise<boolean>} true = 索引可用；false = 刚重建过（内容为空，需要对账补建）
 */
async function ensureIndexHealthy() {
  try {
    if (!await index.isIndexCreated()) {
      await index.createIndex()
      return true
    }
    await index.listItems()
    return true
  } catch (err) {
    indexSerializer.noteRebuild(err.message)
    try {
      await index.deleteIndex()
    } catch (e) {
      console.warn('[memory-vector] 删除损坏索引失败：', e.message)
    }
    await index.createIndex()
    return false
  }
}

/**
 * 初始化记忆向量索引。
 * @returns {Promise<void>}
 */
async function initMemoryVectorStore() {
  return serializeIndexOp(async () => {
    // 启动即体检：索引文件可能在上次进程非正常退出时写坏了，
    // 这时候直接 createIndex 会因为目录已存在而失败，必须先删再建。
    const existed = await index.isIndexCreated()
    if (!existed) {
      await index.createIndex()
      console.log('✅ 记忆向量索引创建成功')
      return
    }
    const healthy = await ensureIndexHealthy()
    if (healthy) {
      console.log('✅ 记忆向量索引已存在，直接加载')
    } else {
      console.log('✅ 记忆向量索引已重建（损坏自愈），存量记忆请调 POST /api/memory/reindex 补建')
    }
  })
}

// ===========================================================================
// 写入
// ===========================================================================

/**
 * 把一条记忆写入向量索引（内部版：调用方已持有队列锁）。
 *
 * @param {string} userId
 * @param {{id:number, content:string, category?:string, importance?:number}} memory
 * @returns {Promise<boolean>}
 */
async function indexMemoryUnsafe(userId, memory) {
  if (!userId || !memory || !memory.content) return false
  try {
    const vector = await getEmbedding(String(memory.content))
    await index.insertItem({
      id: memoryItemId(userId, memory.id),
      vector,
      metadata: {
        userId: String(userId),
        memoryId: Number(memory.id),
        category: memory.category || 'fact',
        importance: Number(memory.importance ?? 50),
        // BM25 语料直接读 SQLite，不必把 content 塞进向量条目；
        // 但对账时要靠它判断"内容被改过"，所以顺手存一份（与文档侧一致）。
        content: String(memory.content)
      }
    })
    invalidateMemoryBm25()
    return true
  } catch (err) {
    // 索引是缓存，写失败不该打断"记住这件事"这件事本身
    console.warn(`[memory-vector] 写入向量索引失败（memory id=${memory?.id}）：${err.message}`)
    return false
  }
}

/**
 * 把一条记忆写入向量索引。
 *
 * @param {string} userId 归属用户
 * @param {{id:number, content:string, category?:string, importance?:number}} memory
 * @returns {Promise<boolean>} 是否写入成功（失败不抛出，调用方按"索引缺失"降级处理）
 */
async function indexMemory(userId, memory) {
  return serializeIndexOp(() => indexMemoryUnsafe(userId, memory))
}

// ===========================================================================
// 删除
// ===========================================================================

/**
 * 从向量索引里删掉一条记忆（内部版：调用方已持有队列锁）。
 * @param {string} userId
 * @param {number} memoryId
 * @returns {Promise<boolean>}
 */
async function deleteMemoryVectorUnsafe(userId, memoryId) {
  if (!userId || !memoryId) return false
  try {
    await index.deleteItem(memoryItemId(userId, memoryId))
    invalidateMemoryBm25()
    return true
  } catch (err) {
    console.warn(`[memory-vector] 删除向量索引失败（memory id=${memoryId}）：${err.message}`)
    return false
  }
}

/**
 * 从向量索引里删掉一条记忆。
 * @param {string} userId
 * @param {number} memoryId
 * @returns {Promise<boolean>}
 */
async function deleteMemoryVector(userId, memoryId) {
  return serializeIndexOp(() => deleteMemoryVectorUnsafe(userId, memoryId))
}

/**
 * 批量从向量索引里删掉多条记忆。
 *
 * 为什么要有批量版：vectra 提供了 deleteItems(ids)，一次 beginUpdate/endUpdate、
 * 一次写盘，O(N) 一遍扫完。逐条 deleteItem 的话每条都要写一次盘，
 * 批量淘汰 10 条就是 10 次写盘——慢，而且写盘次数越多撞上并发写的概率越高。
 *
 * @param {string} userId
 * @param {number[]} memoryIds
 * @returns {Promise<number>} 实际删除条数
 */
async function deleteMemoryVectors(userId, memoryIds) {
  const ids = (memoryIds || []).filter(id => id !== null && id !== undefined)
  if (!userId || !ids.length) return 0
  return serializeIndexOp(async () => {
    try {
      await index.deleteItems(ids.map(id => memoryItemId(userId, id)))
      invalidateMemoryBm25()
      return ids.length
    } catch (err) {
      console.warn(`[memory-vector] 批量删除向量索引失败：${err.message}`)
      return 0
    }
  })
}

// ===========================================================================
// 检索
// ===========================================================================

/**
 * 检索记忆：向量召回（+ 可选 BM25 关键词召回）→ RRF 融合。
 *
 * 为什么不按 importance 过滤：召回阶段要"宁多勿漏"，阈值判断交给 LLM。
 * 这里只保证用户隔离这一条硬边界。
 *
 * ===== options.useBm25：意图路由的入口 =====
 * 由 memory-context 按 query 特征决定要不要开 BM25 分支：
 *   - 含工号/合同号/微信号这类精确标识符 → 开，让高 idf 的罕见 token 兜底；
 *   - 纯语义问句 → 关，避免短句语料上 BM25 的噪声挤掉相关记忆。
 * 不传时按 HYBRID_ENABLED 走（默认开），保持旧调用方行为不变。
 *
 * @param {string} userId
 * @param {string} query 用户当前这句话
 * @param {number} [topK] 召回数，默认 8（比注入条数多，留给 LLM 筛）
 * @param {{useBm25?:boolean}} [options]
 * @returns {Promise<Array<{memoryId:number, score:number, category:string, importance:number, denseRank?:number, bm25Rank?:number}>>}
 */
async function searchMemories(userId, query, topK = 8, options = {}) {
  if (!userId || !query) return []
  const text = String(query)
  const wantBm25 = options.useBm25 !== undefined
    ? Boolean(options.useBm25) && HYBRID_ENABLED
    : HYBRID_ENABLED
  try {
    // bm25-only 模式（本地无模型、禁止下载）：绝不调 pipeline，也不必读向量索引。
    // 记忆 BM25 的语料直接来自 SQLite，完全不依赖向量，所以这里天然可降级。
    if (!local.isVectorMode()) {
      const bm25Index = await getMemoryBm25Index(userId).catch(err => {
        console.warn(`[memory-vector] BM25 索引构建失败：${err.message}`)
        return null
      })
      if (!bm25Index) return []
      const keywordHits = memoryBm25Search(bm25Index, text, topK)
      // 补回详情字段，保持与混合路一致的返回结构。
      // bm25Search 返回的是 { id, score, content }，这里的 id 就是 memoryId。
      const byId = new Map(listActiveMemories(userId).map(m => [m.id, m]))
      return keywordHits.map((h, i) => {
        const m = byId.get(h.id)
        return {
          memoryId: h.id,
          score: h.score,
          category: m?.category || h.category || 'fact',
          importance: m?.importance ?? h.importance ?? 50,
          bm25Rank: i + 1
        }
      })
    }

    // embedding 是耗时大头，放在队列外算，别让一次检索把整个索引操作队列堵住
    const vector = await getEmbedding(text)

    // BM25 倒排读 SQLite，与向量索引的读写锁无关，可以并行构建。
    // 索引坏掉时 ensureIndexHealthy 会自动重建（返回 false），此时向量路为空，
    // 但 BM25 路仍能从 SQLite 召回——这是加 BM25 的额外收益，不依赖索引健康。
    const [denseResult, bm25Index] = await Promise.all([
      serializeIndexOp(async () => {
        const healthy = await ensureIndexHealthy()
        if (!healthy) return [] // 刚重建过，索引是空的
        return index.queryItems(vector, text, topK * 2, { userId: String(userId) })
      }),
      wantBm25 ? getMemoryBm25Index(userId).catch(err => {
        console.warn(`[memory-vector] BM25 索引构建失败：${err.message}`)
        return null
      }) : Promise.resolve(null)
    ])

    const denseHits = (denseResult || []).map(r => ({
      memoryId: r.item.metadata.memoryId,
      score: r.score,
      category: r.item.metadata.category,
      importance: r.item.metadata.importance
    }))

    if (!wantBm25 || !bm25Index) return denseHits.slice(0, topK)

    const keywordHits = memoryBm25Search(bm25Index, text, topK * 2)
    const merged = fuseMemoryRRF(denseHits, keywordHits, topK)

    // 融合结果只有 id/score/rank，需要把详情（category/importance）补回来。
    // 优先从向量候选取；BM25 独家召回的（向量没命中）从 SQLite 有效记忆里取。
    const byId = new Map(denseHits.map(h => [h.memoryId, h]))
    if (merged.some(h => !byId.has(h.memoryId))) {
      for (const m of listActiveMemories(userId)) byId.set(m.id, byId.get(m.id) || {
        memoryId: m.id,
        category: m.category,
        importance: m.importance
      })
    }
    return merged.map(h => {
      const detail = byId.get(h.memoryId)
      return {
        ...h,
        category: detail?.category || 'fact',
        importance: detail?.importance ?? 50
      }
    })
  } catch (err) {
    console.warn(`[memory-vector] 检索失败：${err.message}`)
    return []
  }
}

/**
 * 找出与给定内容最相似的候选记忆（用于写入前的粗筛）。
 *
 * 这里的用途是"缩小 LLM 要看的候选集"，不是"直接判定重复"。
 * 所以 topK 给得小（默认 5），因为候选多了会稀释 LLM 的注意力。
 *
 * @param {string} userId
 * @param {string} content 新写入的内容
 * @param {number} [topK]
 * @returns {Promise<Array<{memoryId:number, score:number}>>}
 */
async function findSimilarMemories(userId, content, topK = 5) {
  return searchMemories(userId, content, topK)
}

// ===========================================================================
// 对账
// ===========================================================================

/**
 * 对账：让向量索引与 SQLite 重新一致。
 *
 * 三种不一致都要处理：
 *   ① SQLite 有、索引没有 → 补建（多半是上次写索引失败）
 *   ② SQLite 删了、索引还在 → 删除（否则会召回到已删除的记忆，
 *      而它的正文已经不在库里，LLM 判定时拿不到原文）
 *   ③ 内容被改过 → 重建（目前 remember 只增不改，但防的是将来加"编辑记忆"接口）
 *
 * ===== 被取代的历史记忆不进索引（这条是实测发现的）=====
 * 第一版把"含被取代记录的全量列表"当作应有集合，结果对账后索引比有效记忆多 1 条。
 * 原因是被取代的旧记忆虽然不再注入，却还占着索引条目——后果有两个：
 *   ① 白占召回位，把真正相关的记忆挤出去；
 *   ② LLM 判定时拿到一条已被推翻的旧事实做候选，可能据此判成 UPDATE（又取代一次）。
 * 所以"应有集合"只认**有效记忆**（superseded_by IS NULL），
 * 被取代的旧记忆在对账时会被清出索引——它的历史仍保留在 SQLite 里可回溯。
 *
 * ===== 为什么整段持有队列锁 =====
 * 对账是"读全量 → 比对 → 多次写"的一串操作，中间不能有别的写插进来，
 * 否则会出现"刚对完账又被别人改了"的竞态。
 * 所以它内部直接调用 *Unsafe 版本（不再二次排队，避免自己等自己）。
 *
 * @param {string} userId 只对账某个用户（删除也只限该用户，绝不碰别人）；不传则对账所有用户
 * @param {Array<object>} dbMemories 该用户（或全体）的记忆列表。单用户对账时只传这个用户的，
 *   否则会以偏概全把别人当成"库里已删"而清出索引。
 * @returns {Promise<{indexed:number, removed:number, rebuilt:number}>}
 */
async function reconcileIndex(userId, dbMemories) {
  return serializeIndexOp(async () => {
    // 索引坏掉时先自愈重建，否则下面 listItems 直接抛，索引永远补不回来
    await ensureIndexHealthy()

    const items = await index.listItems()
    const byKey = new Map(items.map(i => [i.id, i]))

    // 只把"有效记忆"算作应有集合：被取代的旧记忆不进索引
    const wanted = new Map()
    for (const m of dbMemories) {
      if (m.supersededBy || m.superseded_by) continue // 已被新事实取代 → 不该在索引里
      wanted.set(memoryItemId(m.userId ?? userId, m.id), m)
    }

    let indexed = 0
    let rebuilt = 0
    for (const [key, m] of wanted) {
      const existing = byKey.get(key)
      if (!existing) {
        if (await indexMemoryUnsafe(m.userId ?? userId, m)) indexed++
      } else if (existing.metadata?.content !== undefined && existing.metadata.content !== m.content) {
        // 内容变了 → 删了重建
        await deleteMemoryVectorUnsafe(m.userId ?? userId, m.id)
        if (await indexMemoryUnsafe(m.userId ?? userId, m)) rebuilt++
      }
    }

    // ★ 删除必须限定范围：单用户对账只能删这个用户的条目。
    // 原实现遍历索引里所有条目，"不在 wanted 里就删"，而 wanted 只包含当前用户
    // 传进来的记忆——实测 u1 调一次 /api/account/memory/reindex，把 u2 的两条
    // 记忆索引一起删掉了（removed:2），别人的语义检索静默退化成 BM25-only。
    // 这个接口普通用户就能调，所以不是理论风险。
    // 只有 userId 为空（全量对账，运维脚本用）时才允许清理所有用户的孤儿条目。
    const scope = userId ? String(userId) : null
    let removed = 0
    for (const item of items) {
      if (scope && String(item.metadata?.userId ?? '') !== scope) continue // 别人的条目不碰
      if (!wanted.has(item.id)) {
        await index.deleteItem(item.id)
        removed++
      }
    }

    // 对账可能补建/删除/重建了多条，最后统一失效 BM25 缓存一次即可
    if (indexed || rebuilt || removed) invalidateMemoryBm25()

    return { indexed, removed, rebuilt }
  })
}

/**
 * 索引体检：条目数与按用户的分布。
 *
 * rebuildCount 是"索引被自愈重建过几次"——它增长的唯一原因是索引文件损坏，
 * 而索引损坏的唯一原因是并发写没被队列挡住。这个数字应该长期为 0。
 *
 * @returns {Promise<{total:number, byUser:Object<string,number>, rebuildCount:number}>}
 */
async function getMemoryIndexStats() {
  return serializeIndexOp(async () => {
    await ensureIndexHealthy()
    const items = await index.listItems()
    const byUser = {}
    for (const item of items) {
      const u = String(item.metadata?.userId ?? 'unknown')
      byUser[u] = (byUser[u] || 0) + 1
    }
    return { total: items.length, byUser, rebuildCount: indexSerializer.getRebuildCount() }
  })
}

module.exports = {
  initMemoryVectorStore,
  indexMemory,
  deleteMemoryVector,
  deleteMemoryVectors,
  searchMemories,
  findSimilarMemories,
  reconcileIndex,
  getMemoryIndexStats,
  memoryItemId,
  // 混合检索的测试/诊断入口：
  getMemoryBm25Index,
  memoryBm25Search,
  fuseMemoryRRF,
  invalidateMemoryBm25,
  HYBRID_ENABLED
}
