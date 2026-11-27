/**
 * test-memory-e2e.cjs —— 记忆链路端到端验证（不调 LLM）
 *
 * 覆盖：写入 → 向量索引 → 检索 → 分层注入 → 盖章 → 软取代 → 淘汰
 * 为什么要单独一个文件而不是并进 test-memory.cjs：
 * test-memory.cjs 测的是"存储层纯逻辑"（同步、无 IO 依赖）；
 * 这个文件测的是"存储层 + 向量索引 + 注入策略"的协作，依赖 embedding 模型，
 * 跑得慢（首次要加载模型），两者分开才能让日常回归保持秒级。
 *
 * 运行：node test-memory-e2e.cjs
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

// ===== 隔离环境：临时数据库 + 临时向量索引目录 =====
// 不污染真实数据，跑完可整体删掉。
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-e2e-'))
process.env.APP_DB_FILE = path.join(TMP, 'test.db')
process.env.APP_DATA_DIR = path.join(TMP, 'data')

const db = require('./db')
const store = require('./memory-store')
const vector = require('./memory-vector')
const context = require('./memory-context')

let pass = 0
let fail = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}\n      期望：${JSON.stringify(expected)}\n      实际：${JSON.stringify(actual)}`) }
}
function section(title) { console.log(`\n===== ${title} =====`) }

// 造一个测试用户（user_memory.user_id 有外键指向 users.id）
const USER = 'e2e_user'
db.prepare('INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
  .run(USER, USER, 'x', Date.now())

async function main() {
  section('0. 初始化')
  await vector.initMemoryVectorStore()
  const stats0 = await vector.getMemoryIndexStats()
  check('初始索引为空', stats0.total, 0)

  section('1. 写入 + 向量索引')
  const m1 = store.addMemory(USER, '用户叫小明', { importance: 95, category: 'identity' })
  check('写入成功', m1.saved, true)
  const indexed = await vector.indexMemory(USER, { id: m1.id, content: '用户叫小明', category: 'identity', importance: 95 })
  check('向量索引写入成功', indexed, true)

  const m2 = store.addMemory(USER, '用户对花生过敏', { importance: 90, category: 'constraint' })
  await vector.indexMemory(USER, { id: m2.id, content: '用户对花生过敏', category: 'constraint', importance: 90 })
  const m3 = store.addMemory(USER, '用户喜欢用 TypeScript', { importance: 60, category: 'skill' })
  await vector.indexMemory(USER, { id: m3.id, content: '用户喜欢用 TypeScript', category: 'skill', importance: 60 })

  const stats1 = await vector.getMemoryIndexStats()
  check('索引里有 3 条', stats1.total, 3)

  section('2. 向量检索：按内容找相关记忆')
  const hits = await vector.searchMemories(USER, '他叫什么名字', 5)
  check('召回到记忆', hits.length > 0, true)
  check('第一条是"用户叫小明"', hits[0]?.memoryId, m1.id)

  const hits2 = await vector.searchMemories(USER, '有什么东西不能吃', 5)
  check('过敏那条能被召回', hits2.some(h => h.memoryId === m2.id), true)

  section('3. 用户隔离：换个 userId 查不到别人的记忆')
  const otherHits = await vector.searchMemories('someone_else', '他叫什么名字', 5)
  check('查不到别人的记忆', otherHits.length, 0)

  section('4. 分层注入：核心记忆无条件带上，一般记忆靠检索')
  const ctx = await context.buildMemoryContext(USER, '他叫什么名字', [])
  check('注入了 prompt', ctx.prompt.length > 0, true)
  check('核心记忆 2 条全量注入', ctx.stats.core, 2)
  check('注入总数 = 核心 + 检索', ctx.injectedIds.length, ctx.stats.core + ctx.stats.retrieved)
  check('核心记忆 id 都在注入列表里', ctx.injectedIds.includes(m1.id) && ctx.injectedIds.includes(m2.id), true)
  check('prompt 带 id（模型可按 id forget）', ctx.prompt.includes(`[id=${m1.id}]`), true)
  check('prompt 含核心事实小节', ctx.prompt.includes('【必须遵守的核心事实'), true)

  section('5. 盖章：被注入的记忆 last_used_at 要更新')
  const after = store.getMemory(USER, m1.id)
  check('last_used_at 已写入', after.lastUsedAt > 0, true)
  check('access_count 递增', after.accessCount >= 1, true)

  section('6. 软取代：新事实取代旧事实，旧的不再注入')
  const m4 = store.addMemory(USER, '用户的名字是小明', { importance: 95, category: 'identity' })
  const sup = store.supersedeMemory(USER, m1.id, m4.id)
  check('软取代标记成功', sup, true)
  const active = store.listActiveMemories(USER).map(m => m.id)
  check('旧记忆不再有效', active.includes(m1.id), false)
  check('新记忆有效', active.includes(m4.id), true)
  const ctx2 = await context.buildMemoryContext(USER, '他叫什么名字', [])
  check('被取代的旧记忆不进注入', ctx2.injectedIds.includes(m1.id), false)

  section('7. 淘汰：按重要性，不按时间')
  const many = []
  for (let i = 0; i < 5; i++) {
    const r = store.addMemory(USER, `临时事项${i}`, { importance: 10, category: 'fact' })
    many.push(r.id)
  }
  const important = store.addMemory(USER, '用户必须用 pnpm', { importance: 99, category: 'constraint' })
  const before = store.listActiveMemories(USER).length
  const evict = store.evictMemories(USER, 8)
  check('触发了淘汰', evict.evicted.length, before - 8)
  check('最重要的记忆被保留', store.getMemory(USER, important.id) ? true : false, true)

  section('8. 对账：SQLite 与向量索引重新一致')
  const all = store.listMemories(USER, { includeSuperseded: true }).map(m => ({
    id: m.id, content: m.content, userId: USER, category: m.category, importance: m.importance,
    supersededBy: m.supersededBy
  }))
  const rec = await vector.reconcileIndex(USER, all)
  check('对账完成（补建+删除）', rec.indexed + rec.removed + rec.rebuilt >= 0, true)
  const stats2 = await vector.getMemoryIndexStats()
  check('对账后索引条数与 SQLite 有效条数一致', stats2.total, store.listActiveMemories(USER).length)
  check('被取代的旧记忆已清出索引', (await vector.searchMemories(USER, '用户叫小明', 5)).some(h => h.memoryId === m1.id), false)

  section('9. 删除记忆要同步删向量')
  const victim = store.listActiveMemories(USER)[0]
  store.deleteMemory(USER, victim.id)
  await vector.deleteMemoryVector(USER, victim.id)
  const stats3 = await vector.getMemoryIndexStats()
  check('索引条数减一', stats3.total, stats2.total - 1)

  section('10. 淘汰：被淘汰的记忆必须同步清出向量索引')
  // 为什么单独测这一组：淘汰是"删数据库记录"，索引是"可重建的缓存"。
  // 两者不同步的后果是检索会召回一条库里已经不存在的记忆——
  // LLM 判定拿到这种"查无实据"的候选，可能据此误判成 NOOP，把本该写入的新事实吞掉。
  // 生产链路（index.js 的 maintainMemoryCapacity）在 evictMemories 之后逐条 deleteMemoryVector，
  // 这里复刻同样的顺序来验证。
  const toBeEvicted = []
  for (let i = 0; i < 3; i++) {
    const r = store.addMemory(USER, `待淘汰事项${i}`, { importance: 5, category: 'fact' })
    await vector.indexMemory(USER, { id: r.id, content: r.content, userId: USER, category: 'fact', importance: 5 })
    toBeEvicted.push(r.id)
  }
  const statsBeforeEvict = await vector.getMemoryIndexStats()
  const evictedRes = store.evictMemories(USER, 2)
  check('触发了淘汰', evictedRes.evicted.length > 0, true)
  // 生产链路的同步清理（批量版：一次写盘，不是逐条删）
  await vector.deleteMemoryVectors(USER, evictedRes.evicted)
  const statsAfterEvict = await vector.getMemoryIndexStats()
  check('索引条数按被淘汰条数同步减少', statsBeforeEvict.total - statsAfterEvict.total, evictedRes.evicted.length)
  const afterHits = await vector.searchMemories(USER, '待淘汰事项', 10)
  check('被淘汰的记忆检索不到', afterHits.some(h => evictedRes.evicted.includes(h.memoryId)), false)
  check('未淘汰的记忆仍能检索到', afterHits.length > 0, true)

  section('11. 并发：索引操作排队，不会把索引文件写坏')
  // 这组用例是为了锁住一个实测踩到过的真 bug：
  // vectra 的 LocalIndex 没有任何并发保护——写盘是 fs.writeFile（非原子的
  // "写临时文件+rename"），它用实例字段 this._update 表示"当前更新"，
  // 而 endUpdate() 会把这个字段清空。所以两个写操作重叠时的后果是：
  //   ① 两次 writeFile 交错 → index.json 内容混杂 → JSON.parse 直接抛
  //      "Unexpected non-whitespace character after JSON"，索引文件损坏且无法自愈；
  //   ② 一个写清空 _update 后另一个继续操作 → TypeError。
  // 修复方式是在 memory-vector.js 里给所有索引操作加串行队列（读写都排队）。
  // 修复前用 Promise.all 批量删除时当场复现了 ①。
  const concIds = []
  for (let i = 0; i < 8; i++) {
    const r = store.addMemory(USER, `并发记忆${i}`, { importance: 30, category: 'fact' })
    concIds.push(r.id)
  }
  // 8 个并发写入
  const writeResults = await Promise.all(concIds.map((id, i) => vector.indexMemory(USER, {
    id, content: `并发记忆${i}`, userId: USER, category: 'fact', importance: 30
  })))
  // 关键断言：8 个写入必须全部成功。
  // 为什么必须断言返回值而不是只看"索引还能读"：indexMemory 内部有 try/catch，
  // 并发冲突抛的 "No update in progress" / TypeError 会被它吞掉并返回 false。
  // 所以并发 bug 的真实表现是"索引里悄悄少了条目"——不检查返回值就发现不了。
  check('8 个并发写入全部成功（没有被静默吞掉的失败）', writeResults.filter(Boolean).length, 8)
  const indexedCount = (await vector.getMemoryIndexStats()).byUser[USER] || 0
  check('并发写入的条目都在索引里', indexedCount >= 8, true)
  // 删除、删除、写入同时进行
  await Promise.all([
    vector.deleteMemoryVectors(USER, concIds.slice(0, 3)),
    vector.deleteMemoryVectors(USER, concIds.slice(3, 6)),
    vector.indexMemory(USER, {
      id: 990001, content: '并发期间插入的库外记忆', userId: USER, category: 'fact', importance: 30
    })
  ])
  // 关键断言：索引文件仍然可解析。坏掉时这一行会抛 JSON 解析错误而不是返回条数。
  const statsAfterRace = await vector.getMemoryIndexStats()
  check('并发操作后索引文件仍然可读（没被写坏）', typeof statsAfterRace.total, 'number')
  // 最关键的一条：自愈次数必须是 0。
  // 因为自愈机制会把损坏的索引重建掉，表面上"一切正常"——
  // 如果只断言"索引还能读"，并发 bug 会被自愈掩盖成一条绿色用例。
  // rebuildCount > 0 就说明索引文件真的被并发写坏过。
  check('并发操作没有造成索引损坏（自愈次数为 0）', statsAfterRace.rebuildCount, 0)
  // 再对账一次，验证并发没有留下永久残留（那条库外的记忆会被清掉）
  const allFinal = store.listMemories(USER, { includeSuperseded: true }).map(m => ({
    id: m.id, content: m.content, userId: USER, category: m.category, importance: m.importance,
    supersededBy: m.supersededBy
  }))
  await vector.reconcileIndex(USER, allFinal)
  const statsFinal = await vector.getMemoryIndexStats()
  check('并发操作后对账能恢复一致', statsFinal.total, store.listActiveMemories(USER).length)
  check('并发期间插入的库外记忆已被对账清掉', (await vector.searchMemories(USER, '并发期间插入', 10)).some(h => h.memoryId === 990001), false)

  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`)
  console.log(`临时目录：${TMP}`)
  db.close?.()
  process.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error('\n测试异常：', err)
  process.exit(1)
})
