/**
 * memory-store.js —— 跨会话长期记忆的读写（SQLite 事实来源）
 *
 * ===== 设计取舍 =====
 * ① 只存"一句话事实"，不存对话摘要：摘要体积大、新旧混杂，注入上下文既费 token
 *    又引入噪声；离散事实可以逐条去重、逐条淘汰。
 * ② 去重用"精确匹配"而不是相似度：同一条事实模型大概率原样复述（"用户叫小明"），
 *    精确匹配已经能挡住绝大多数重复；相似度去重要引入 embedding，复杂度不成比例。
 *    真出现措辞不同的重复条目，靠容量淘汰（最旧的先出局）兜底，不追求完美。
 * ③ 容量上限 MEMORY_CAP：记忆是"最近最重要的胜出"——超过上限删最旧的。
 *    长期记忆列表越长注入越贵，且旧记忆对当前对话的帮助递减。
 * ④ 写入走同步 SQLite：单条 INSERT 微秒级，工具 execute 里直接调不用 await。
 *
 * ===== v6 之后新增的四件事（原来缺这四样，导致四个能力做不出来）=====
 * ① superseded_by —— 软取代标记。
 *    原来矛盾记忆只能硬删，而硬删要求 forget 精确匹配原文、模型还必须记得先删；
 *    一旦模型忘了先删，"喜欢花生"和"喜欢坚果"就无标记共存，注入时模型只能靠日期自己猜。
 *    现在"新事实取代旧事实"是数据状态：旧记忆打上 superseded_by，不再注入，但历史保留可回溯。
 * ② importance —— LLM 打的重要性分（0-100），让淘汰可以"按重要性"而不是纯按时间。
 *    解决"用户对花生过敏"被"用户今天想喝咖啡"挤掉的问题。
 * ③ last_used_at / access_count —— 支撑时效衰减。
 *    只有写入时间时，长期没用过的记忆和昨天用过的记忆在注入时权重完全一样；
 *    有了"最近什么时候用过"，才能按衰减系数给检索结果重新打分。
 * ④ category —— 分层注入的依据。
 *    identity / constraint 这类"必须永远带上"的事实不能靠相关性检索捞，
 *    否则用户问"帮我写个函数"时检索召回为空，模型就不知道用户是谁、对什么过敏。
 *
 * ===== 这个文件为什么不做向量检索 =====
 * 向量检索需要 embedding（异步）和专门的索引文件，那部分在 memory-vector.js；
 * 本文件只管 SQLite，是唯一的事实来源。两者的同步由 memory-vector.js 的对账逻辑保证。
 * 分开的理由：注入链路上"决定注入哪几条"的逻辑要能被单测直接调用，
 * 混进异步 IO 之后就没法用同步断言测了。
 */
const db = require('./db')

// 记忆条数上限。50 条 × 平均 20 token ≈ 1000 token 注入开销，可控；
// 想调整走环境变量，不改代码。
const MEMORY_CAP = Number(process.env.MEMORY_CAP || 50)

/** 单条记忆注入上下文的最大长度：防止模型把一大段对话当"事实"整段塞进来 */
const MAX_CONTENT_LEN = 200

// ===========================================================================
// 衰减（decay）：借鉴 Mem0 的做法——最近被用过的记忆加权，长期没用过的降权，
// 但都不删除。这跟"淘汰"是两件事：淘汰真的会删记录，衰减只是检索时的重排。
// ===========================================================================

/** 衰减分档的天数阈值 */
const DECAY_RECENT_DAYS = 7     // 最近用过 → 强加权
const DECAY_MID_DAYS = 30       // 用过但有点久 → 不加权不惩罚
const DECAY_OLD_DAYS = 90       // 很久没用 → 轻度降权
const DECAY_STALE_DAYS = 180    // 几乎没再用 → 显著降权（但仍保留，删不删交给淘汰）

/** 各档的权重系数 */
const DECAY_FACTORS = {
  recent: 1.5,
  mid: 1.0,
  aging: 0.6,
  stale: 0.3
}

/**
 * 计算一条记忆的衰减系数。
 *
 * 为什么不按"最近一次使用"和"创建时间"两个口径混着算：
 * last_used_at=0 表示这条记忆从来没被注入过（老数据默认 0），
 * 这时候应该回落到 created_at，否则一批老记忆一上来就全是 stale 系数、被集体降权。
 *
 * @param {{created_at?:number, last_used_at?:number, createdAt?:number, lastUsedAt?:number}} memory
 * @param {number} [now] 当前时间戳，便于测试注入固定时间
 * @returns {number} 衰减系数（0.3 ~ 1.5）
 */
function decayFactor(memory, now = Date.now()) {
  const created = Number(memory.created_at ?? memory.createdAt ?? 0) || 0
  const used = Number(memory.last_used_at ?? memory.lastUsedAt ?? 0) || 0
  // 从未被使用过 → 用创建时间兜底
  const reference = used > 0 ? used : created
  if (!reference) return DECAY_FACTORS.mid
  const days = (now - reference) / 86400000
  if (days <= DECAY_RECENT_DAYS) return DECAY_FACTORS.recent
  if (days <= DECAY_MID_DAYS) return DECAY_FACTORS.mid
  if (days <= DECAY_OLD_DAYS) return DECAY_FACTORS.aging
  return DECAY_FACTORS.stale
}

/**
 * 记忆的综合分：重要性 × 衰减。
 * 用于两处——淘汰时挑该保留哪些、检索后重排。
 * @param {object} memory
 * @param {number} [now]
 * @returns {number}
 */
function memoryScore(memory, now = Date.now()) {
  const importance = Number(memory.importance ?? 50)
  return importance * decayFactor(memory, now)
}

// ===========================================================================
// 分类与分层注入
// ===========================================================================

/**
 * 这些分类的记忆永远全量注入，不参与"按需检索"。
 *
 * 为什么不能全靠相关性检索：用户问"帮我写个快速排序"时，
 * 检索"用户对花生过敏"根本不会出现在 top-K 里——但这条恰恰是最不能丢的。
 * 身份（我是谁）和约束（我不能吃什么）属于"不问也要知道"的信息。
 */
const CORE_CATEGORIES = ['identity', 'constraint']

/** 重要性达到这个值的记忆也视为核心记忆 */
const CORE_IMPORTANCE = 80

/**
 * 判断一条记忆是否属于"核心记忆"（必须无条件注入）。
 * @param {object} memory
 * @returns {boolean}
 */
function isCoreMemory(memory) {
  if (CORE_CATEGORIES.includes(memory.category)) return true
  return Number(memory.importance ?? 50) >= CORE_IMPORTANCE
}

// ===========================================================================
// 读写
// ===========================================================================

/**
 * 在一个事务里执行一段批量写操作。
 *
 * 为什么自己包一层而不是用现成的 transaction 助手：
 * 本项目用的是 Node 22 内置的 node:sqlite，它没有 better-sqlite3 的 db.transaction()，
 * 只能自己发 BEGIN / COMMIT / ROLLBACK。
 * 为什么要显式事务：批量 UPDATE（touchMemories）和批量 DELETE（evictMemories）
 * 都是"要么全成功要么全不做"的语义，不加事务的话中途异常会留下半截状态
 * ——比如淘汰只删了一半，记忆条数既不超限也不达标的中间态，比不删还难排查。
 *
 * @param {() => void} fn
 * @returns {*} fn 的返回值
 */
function withTransaction(fn) {
  db.exec('BEGIN')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    try { db.exec('ROLLBACK') } catch (_) { /* 回滚失败时保留原始错误 */ }
    throw err
  }
}

/**
 * 写入一条记忆。幂等友好：完全相同的 content 不重复插入。
 *
 * @param {string} userId 归属用户
 * @param {string} content 一句话事实（超长会被截断，避免上下文被撑爆）
 * @param {{importance?:number, confidence?:number, category?:string}} [meta] 附加元信息
 * @returns {{saved: boolean, content: string, id?: number, reason?: string}}
 *          saved=false 表示重复未写入；reason 区分是"完全重复"还是"判定为无需新增"
 */
function addMemory(userId, content, meta = {}) {
  const text = String(content || '').trim().slice(0, MAX_CONTENT_LEN)
  if (!userId || !text) return { saved: false, content: '', reason: 'empty' }
  const exists = db.prepare('SELECT id FROM user_memory WHERE user_id = ? AND content = ?').get(userId, text)
  if (exists) return { saved: false, content: text, id: exists.id, reason: 'duplicate' }
  const now = Date.now()
  const info = db.prepare(`
    INSERT INTO user_memory
      (user_id, content, created_at, updated_at, last_used_at, importance, confidence, access_count, category)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    userId,
    text,
    now,
    now,
    0, // last_used_at：还没被注入过，0 表示"从未使用"
    Number.isFinite(meta.importance) ? Math.round(meta.importance) : 50,
    Number.isFinite(meta.confidence) ? meta.confidence : 1.0,
    0,
    meta.category || 'fact'
  )
  return { saved: true, content: text, id: Number(info.lastInsertRowid) }
}

/**
 * 取某用户的全部记忆（按时间正序：早的先说，符合"背景介绍"的阅读习惯）。
 *
 * @param {string} userId
 * @param {{includeSuperseded?:boolean}} [opts]
 *        includeSuperseded=true 时连被取代的历史记录一起返回（管理界面/审计用）
 * @returns {Array<object>}
 */
function listMemories(userId, opts = {}) {
  if (!userId) return []
  const sql = opts.includeSuperseded
    ? `SELECT id, content, created_at AS createdAt, updated_at AS updatedAt,
              last_used_at AS lastUsedAt, importance, confidence,
              access_count AS accessCount, category, superseded_by AS supersededBy
         FROM user_memory WHERE user_id = ? ORDER BY created_at ASC, id ASC`
    : `SELECT id, content, created_at AS createdAt, updated_at AS updatedAt,
              last_used_at AS lastUsedAt, importance, confidence,
              access_count AS accessCount, category, superseded_by AS supersededBy
         FROM user_memory WHERE user_id = ? AND superseded_by IS NULL
         ORDER BY created_at ASC, id ASC`
  return db.prepare(sql).all(userId)
}

/**
 * 取某用户"当前有效"的记忆（未被新事实取代）。
 * 注入链路只认这一批——被取代的旧记忆留着是为了可回溯，不是为了继续影响模型。
 * @param {string} userId
 * @returns {Array<object>}
 */
function listActiveMemories(userId) {
  return listMemories(userId, { includeSuperseded: false })
}

/**
 * 按 id 取一条记忆（归属校验：只能取自己的）。
 * @param {string} userId
 * @param {number} id
 * @returns {object|undefined}
 */
function getMemory(userId, id) {
  if (!userId) return undefined
  return db.prepare(`
    SELECT id, content, created_at AS createdAt, updated_at AS updatedAt,
           last_used_at AS lastUsedAt, importance, confidence,
           access_count AS accessCount, category, superseded_by AS supersededBy
      FROM user_memory WHERE user_id = ? AND id = ?
  `).get(userId, id)
}

/**
 * 删除一条记忆（前端管理界面/模型修正错误记忆时用）。
 * @param {string} userId 归属校验：只能删自己的
 * @param {number} id
 * @returns {boolean} 是否真的删了
 */
function deleteMemory(userId, id) {
  const info = db.prepare('DELETE FROM user_memory WHERE user_id = ? AND id = ?').run(userId, id)
  return info.changes > 0
}

/** 兜底工具：测试/管理用，给用户一个"忘掉某件事"的口子（按内容精确匹配） */
function forgetMemory(userId, content) {
  const text = String(content || '').trim()
  if (!text) return false
  const info = db.prepare('DELETE FROM user_memory WHERE user_id = ? AND content = ?').run(userId, text)
  return info.changes > 0
}

/**
 * 软取代：把旧记忆标记为"已被新记忆取代"。
 *
 * 为什么是软取代而不是直接删：
 *   ① 删除是破坏性的，一旦删错就找不回来了；标记保留了完整历史，可回溯、可审计。
 *   ② 模型不擅长"先删旧的再存新的"这个组合动作——必须精确复述原文才能删掉。
 *      改成"新事实进来时自动把冲突的旧事实标记掉"，就把正确性从"依赖模型自觉"
 *      变成"由数据层保证"。
 *   ③ 被取代的旧记忆不再注入，模型不会同时看到两条矛盾事实。
 *
 * @param {string} userId
 * @param {number} oldId 被取代的旧记忆 id
 * @param {number} newId 取代它的新记忆 id
 * @returns {boolean} 是否成功标记
 */
function supersedeMemory(userId, oldId, newId) {
  const info = db.prepare(
    'UPDATE user_memory SET superseded_by = ?, updated_at = ? WHERE user_id = ? AND id = ? AND superseded_by IS NULL'
  ).run(newId, Date.now(), userId, oldId)
  return info.changes > 0
}

/**
 * 标记一批记忆"刚刚被使用过"。
 *
 * 为什么要单独批量更新：注入链路每轮都要给被注入的记忆盖章（last_used_at + access_count），
 * 这是衰减系数的唯一数据来源。如果不在这里维护，衰减永远算不出来，
 * "最近用过的加权"就退化成了"最近创建的加权"，跟原来没区别。
 *
 * @param {string} userId
 * @param {number[]} ids 本轮实际注入的记忆 id
 * @returns {number} 更新条数
 */
function touchMemories(userId, ids) {
  const list = (ids || []).filter(id => Number.isInteger(id) || /^\d+$/.test(String(id)))
  if (!userId || !list.length) return 0
  const now = Date.now()
  const stmt = db.prepare(
    'UPDATE user_memory SET last_used_at = ?, access_count = access_count + 1 WHERE user_id = ? AND id = ?'
  )
  let changed = 0
  withTransaction(() => {
    for (const id of list) {
      changed += stmt.run(now, userId, Number(id)).changes
    }
  })
  return changed
}

/**
 * 按"重要性优先、衰减次之"加权淘汰超额的记忆。
 *
 * 原来这里是"最旧先出"，问题很具体："用户对花生过敏"（写于三个月前）
 * 会被"用户今天想喝咖啡"（写于昨天）挤掉——重要的先没了。
 *
 * ===== 为什么排序键是 importance 在前、衰减在后（而不是合成一个分）=====
 * 第一版把衰减直接乘进分数：score = importance × decay。实测（test-memory.cjs 第 7 组）
 * 发现这样会淘汰掉"用户对花生过敏"：
 *   重要但久未使用：importance 95 × decay 0.3 = 28.5
 *   不重要但刚用过：importance 20 × decay 1.5 = 30.0  ← 反而更高，被留下
 * 原因是"从未被检索召回过"在这套系统里更可能是"还没到需要它的时候"，
 * 而不是"用户已经不关心了"——衰减对这个场景惩罚过重。
 *
 * Mem0 那边也是把这两件事分开的：decay 是检索时重排（nothing gets removed），
 * eviction 才是删除。所以这里的排序键拆成两级：
 *   第一级 importance 降序 —— 重要性是硬约束，高重要性记忆不会被低重要性的挤掉；
 *   第二级 memoryScore 降序 —— importance 相同时（常见于默认值 50），
 *     才让"最近被用过"的优先留下。
 *
 * @param {string} userId
 * @param {number} [cap] 保留条数上限，默认 MEMORY_CAP
 * @param {number[]} [protectIds] 强制保留的 id（本次刚写入的记忆）。
 *   为什么要这个参数：淘汰挂在写入路径上，如果不做保护会出现这种荒谬场景——
 *   记忆总数刚好超上限时，用户刚说"记住 X"，X 因为 importance 低被同一次写入触发的淘汰
 *   立刻删掉，用户反馈就成了"我让你记住的东西转头就没了"。
 *   保护的语义是"至少活过这一次写入"，之后它就和其他记忆一样参与正常淘汰。
 * @returns {{evicted:number[], kept:number[]}} 被淘汰与保留的 id 列表
 */
function evictMemories(userId, cap = MEMORY_CAP, protectIds = []) {
  const all = listActiveMemories(userId)
  if (all.length <= cap) return { evicted: [], kept: all.map(m => m.id) }
  const now = Date.now()
  const ranked = [...all].sort((a, b) => {
    // 第一级：重要性（硬约束）
    const byImportance = Number(b.importance ?? 50) - Number(a.importance ?? 50)
    if (byImportance !== 0) return byImportance
    // 第二级：加权分（含衰减与新近程度），仅在重要性相同时起作用
    const byScore = memoryScore(b, now) - memoryScore(a, now)
    if (byScore !== 0) return byScore
    return b.createdAt - a.createdAt
  })
  const kept = ranked.slice(0, cap)
  // 被保护的记忆如果排在 cap 之外，要拉回来——它挤掉的是别的低分记忆，不是自己被删。
  // 因此 kept 的数量可能是 cap + 保护项数量：cap 是"目标容量"而不是"硬上限"，
  // 差值最多等于本次保护的记忆条数（正常路径上就是 1 条）。
  const keepIds = new Set(kept.map(m => m.id))
  for (const pid of protectIds.map(Number)) {
    if (Number.isFinite(pid) && ranked.some(m => m.id === pid)) keepIds.add(pid)
  }
  const finalKept = ranked.filter(m => keepIds.has(m.id))
  const evictIds = ranked.filter(m => !keepIds.has(m.id)).map(m => m.id)
  if (evictIds.length) {
    const stmt = db.prepare('DELETE FROM user_memory WHERE user_id = ? AND id = ?')
    withTransaction(() => {
      for (const id of evictIds) stmt.run(userId, id)
    })
  }
  return { evicted: evictIds, kept: finalKept.map(m => m.id) }
}

/**
 * 清理过期的"被取代历史"，只保留最近 keep 条。
 *
 * 为什么要清理：软取代保证历史不丢，但历史会无限增长。
 * 只保留最近的若干条，既能回溯"上个月它到底记得什么"，
 * 又不会让历史记录挤占有效记忆的容量或检索资源。
 *
 * @param {string} userId
 * @param {number} [keep] 保留条数
 * @returns {number[]} 被清理的 id
 */
function pruneSuperseded(userId, keep = 20) {
  if (!userId) return []
  const rows = db.prepare(`
    SELECT id FROM user_memory
     WHERE user_id = ? AND superseded_by IS NOT NULL
     ORDER BY updated_at DESC, id DESC
  `).all(userId)
  if (rows.length <= keep) return []
  const stale = rows.slice(keep).map(r => r.id)
  const stmt = db.prepare('DELETE FROM user_memory WHERE user_id = ? AND id = ?')
  withTransaction(() => {
    for (const id of stale) stmt.run(userId, id)
  })
  return stale
}

/**
 * 删除某个用户的全部记忆（合规删除/账号注销时用）。
 * @param {string} userId
 * @returns {number} 删除条数
 */
function deleteByUser(userId) {
  if (!userId) return 0
  return db.prepare('DELETE FROM user_memory WHERE user_id = ?').run(userId).changes
}

module.exports = {
  addMemory,
  listMemories,
  listActiveMemories,
  getMemory,
  deleteMemory,
  forgetMemory,
  supersedeMemory,
  touchMemories,
  evictMemories,
  pruneSuperseded,
  deleteByUser,
  decayFactor,
  memoryScore,
  isCoreMemory,
  MEMORY_CAP,
  MAX_CONTENT_LEN,
  CORE_CATEGORIES,
  CORE_IMPORTANCE,
  DECAY_FACTORS
}
