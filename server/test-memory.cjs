/**
 * test-memory.cjs —— 记忆存储层的单测（确定性，不调模型、不联网）
 *
 * 为什么要专门写这一层：
 * memory-store.js 是唯一直接写用户持久化数据的地方，改坏了就是"用户记忆凭空消失"，
 * 而这种故障不会报错、只会在几天后被用户发现。之前它零测试覆盖，是个实打实的风险敞口。
 *
 * 怎么保证不碰正式库：
 * APP_DB_FILE 指到 /tmp 下的临时文件，且必须在 require('./db') 之前设置——
 * db.js 在模块加载时就打开了数据库连接，之后再改环境变量没有作用。
 */
process.env.APP_DB_FILE = process.env.APP_DB_FILE || '/tmp/test-memory-store.db'

const fs = require('fs')
const path = require('path')

// 每次跑之前清空临时库，保证用例之间不互相污染
try { fs.unlinkSync(process.env.APP_DB_FILE) } catch (_) { /* 本来就没有 */ }

const db = require('./db')
const store = require('./memory-store')

let passed = 0
let failed = 0
const failures = []

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    passed++
    console.log(`  ✓ ${name}`)
  } else {
    failed++
    failures.push(`${name}\n      期望：${JSON.stringify(expected)}\n      实际：${JSON.stringify(actual)}`)
    console.log(`  ✗ ${name}\n      期望：${JSON.stringify(expected)}\n      实际：${JSON.stringify(actual)}`)
  }
}

// ---------------------------------------------------------------------------
// 准备测试用户（user_memory.user_id 有外键指向 users.id）
// ---------------------------------------------------------------------------
const U1 = 'mem_test_u1'
const U2 = 'mem_test_u2'
const now = Date.now()
for (const id of [U1, U2]) {
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(id, `username_${id}`, 'scrypt$test$test', now)
}

// ---------------------------------------------------------------------------
console.log('\n【1】表结构：v6 迁移后的新列都存在')
{
  const cols = db.prepare('PRAGMA table_info(user_memory)').all().map(c => c.name)
  for (const col of ['updated_at', 'last_used_at', 'importance', 'confidence', 'access_count', 'superseded_by', 'category']) {
    check(`user_memory 有 ${col} 列`, cols.includes(col), true)
  }
}

// ---------------------------------------------------------------------------
console.log('\n【2】写入：幂等 + 长度截断 + 元信息落库')
{
  const first = store.addMemory(U1, '用户叫小明', { importance: 90, confidence: 0.9, category: 'identity' })
  check('首次写入 saved=true', first.saved, true)
  check('返回了新 id', typeof first.id, 'number')

  const again = store.addMemory(U1, '用户叫小明')
  check('完全重复不写入', again.saved, false)
  check('重复原因标记为 duplicate', again.reason, 'duplicate')

  const long = store.addMemory(U1, 'x'.repeat(500))
  check('超长被截断到 200', long.content.length, 200)

  const empty = store.addMemory(U1, '   ')
  check('空白内容不写入', empty.saved, false)

  const row = store.getMemory(U1, first.id)
  check('importance 已落库', row.importance, 90)
  check('confidence 已落库', row.confidence, 0.9)
  check('category 已落库', row.category, 'identity')
  check('新记忆 last_used_at 初始为 0', row.lastUsedAt, 0)
}

// ---------------------------------------------------------------------------
console.log('\n【3】归属校验：不能碰别人的记忆')
{
  const mine = store.addMemory(U1, '用户对花生过敏', { importance: 95, category: 'constraint' })
  check('按 id 删别人的记忆返回 false', store.deleteMemory(U2, mine.id), false)
  check('按内容删别人的记忆返回 false', store.forgetMemory(U2, '用户对花生过敏'), false)
  check('自己的记忆还在', !!store.getMemory(U1, mine.id), true)
}

// ---------------------------------------------------------------------------
console.log('\n【4】软取代：旧记忆不再注入，但历史保留')
{
  const old = store.addMemory(U1, '用户喜欢花生', { importance: 60, category: 'preference' })
  const neu = store.addMemory(U1, '用户喜欢坚果', { importance: 60, category: 'preference' })
  check('取代成功', store.supersedeMemory(U1, old.id, neu.id), true)

  const active = store.listActiveMemories(U1)
  check('有效记忆里不含旧条', active.some(m => m.id === old.id), false)
  check('有效记忆里含新条', active.some(m => m.id === neu.id), true)

  const all = store.listMemories(U1, { includeSuperseded: true })
  check('含历史的查询能查到旧条', all.some(m => m.id === old.id), true)
  check('旧条标记了 superseded_by', all.find(m => m.id === old.id).supersededBy, neu.id)

  check('不能取代不属于自己的记忆', store.supersedeMemory(U2, old.id, neu.id), false)
}

// ---------------------------------------------------------------------------
console.log('\n【5】衰减：按"最近什么时候用过"分档')
{
  const day = 86400000
  const mk = (usedDaysAgo) => ({
    created_at: now - 400 * day,
    last_used_at: now - usedDaysAgo * day
  })
  check('7 天内用过 → 1.5', store.decayFactor(mk(1)), 1.5)
  check('30 天内用过 → 1.0', store.decayFactor(mk(20)), 1.0)
  check('90 天内用过 → 0.6', store.decayFactor(mk(60)), 0.6)
  check('超过 180 天 → 0.3', store.decayFactor(mk(200)), 0.3)
  check('从未使用过则回落到创建时间', store.decayFactor({ created_at: now - 3 * day, last_used_at: 0 }), 1.5)
  check('从未使用过且创建已久 → 落到对应档位', store.decayFactor({ created_at: now - 60 * day, last_used_at: 0 }), 0.6)
  check('综合分 = 重要性 × 衰减', store.memoryScore({ importance: 80, created_at: now, last_used_at: now }), 120)
}

// ---------------------------------------------------------------------------
console.log('\n【6】分层：核心记忆无条件注入')
{
  check('identity 分类是核心', store.isCoreMemory({ category: 'identity', importance: 10 }), true)
  check('constraint 分类是核心', store.isCoreMemory({ category: 'constraint', importance: 10 }), true)
  check('importance>=80 是核心', store.isCoreMemory({ category: 'fact', importance: 80 }), true)
  check('普通 fact 且分不高 → 非核心', store.isCoreMemory({ category: 'fact', importance: 40 }), false)
}

// ---------------------------------------------------------------------------
console.log('\n【7】淘汰：按"重要性 × 衰减"加权，而不是最旧先出')
{
  const U3 = 'mem_test_u3'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U3, 'username_u3', 'scrypt$test$test', now)
  const day = 86400000
  // 重要但很旧（该留）vs 不重要但很新（该走）
  store.addMemory(U3, '用户对花生过敏', { importance: 95, category: 'constraint' })
  const important = store.listActiveMemories(U3)[0]
  db.prepare('UPDATE user_memory SET created_at = ?, last_used_at = 0 WHERE id = ?')
    .run(now - 300 * day, important.id)

  store.addMemory(U3, '用户今天想喝咖啡', { importance: 20, category: 'fact' })
  const trivial = store.listActiveMemories(U3)[1]
  db.prepare('UPDATE user_memory SET created_at = ?, last_used_at = ? WHERE id = ?')
    .run(now - 1 * day, trivial.id)

  const res = store.evictMemories(U3, 1)
  check('超出上限触发淘汰', res.evicted.length, 1)
  check('被淘汰的是"不重要但很新"那条', res.evicted[0], trivial.id)
  check('"重要但很旧"那条被保留', store.getMemory(U3, important.id) ? true : false, true)
}

// ---------------------------------------------------------------------------
console.log('\n【7b】淘汰：衰减不能压过重要性（第一版实现的真实缺陷）')
{
  const U3B = 'mem_test_u3b'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U3B, 'username_u3b', 'scrypt$test$test', now)
  const day = 86400000
  // 重要但 300 天没被检索召回过：衰减系数 0.3
  const important = store.addMemory(U3B, '用户对花生过敏', { importance: 95, category: 'constraint' })
  db.prepare('UPDATE user_memory SET created_at = ?, last_used_at = 0 WHERE id = ?')
    .run(now - 300 * day, important.id)
  // 不重要但刚被用过：衰减系数 1.5
  const trivial = store.addMemory(U3B, '用户今天想喝咖啡', { importance: 20, category: 'fact' })
  db.prepare('UPDATE user_memory SET created_at = ?, last_used_at = ? WHERE id = ?')
    .run(now - 1 * day, trivial.id)

  // 若按合成分（importance × decay）排序：28.5 < 30.0，重要的会被淘汰——这是错的
  const importantDecayed = 95 * 0.3
  const trivialBoosted = 20 * 1.5
  check('前提：合成分会误淘汰重要记忆', importantDecayed < trivialBoosted, true)

  const res = store.evictMemories(U3B, 1)
  check('实际淘汰的是低重要性那条', res.evicted[0], trivial.id)
  check('高重要性记忆仍在库里', !!store.getMemory(U3B, important.id), true)
}

// ---------------------------------------------------------------------------
console.log('\n【7c】淘汰：刚写入的记忆受保护，不会被同一次写入触发淘汰删掉')
{
  const U3C = 'mem_test_u3c'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U3C, 'username_u3c', 'scrypt$test$test', now)

  // 5 条，上限 2。低分的三条里挑一条当"刚写入的"来保护。
  store.addMemory(U3C, '高分记忆', { importance: 90 })
  store.addMemory(U3C, '中分记忆甲', { importance: 20 })
  store.addMemory(U3C, '中分记忆乙', { importance: 20 })
  store.addMemory(U3C, '中分记忆丙', { importance: 20 })
  const fresh = store.addMemory(U3C, '刚写入的低分记忆', { importance: 10 })

  // 关键语义：保护项挤掉的是"别的低分记忆"的名额，它自己不会被删。
  // 所以 5 条、上限 2、保护 1 条 → 保留 3 条（2 + 1），淘汰 2 条。
  const res = store.evictMemories(U3C, 2, [fresh.id])
  check('触发淘汰', res.evicted.length, 2)
  check('受保护的刚写入记忆不在淘汰名单里', res.evicted.includes(fresh.id), false)
  check('受保护的刚写入记忆仍在库里', !!store.getMemory(U3C, fresh.id), true)
  check('保留数 = 上限 + 保护数', res.kept.length, 3)
  check('高分记忆始终保留', res.evicted.includes(
    store.listMemories(U3C).find(m => m.content === '高分记忆').id
  ), false)

  // 保护一个不存在的 id：不能报错，也不能凭空多保留一条
  const res2 = store.evictMemories(U3C, 2, [999999])
  check('保护不存在的 id 不报错、不额外保留', res2.kept.length, 2)
}

console.log('\n【7d】淘汰：不加保护时，刚写入的低分记忆照样会被淘汰（对照组）')
{
  const U3D = 'mem_test_u3d'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U3D, 'username_u3d', 'scrypt$test$test', now)

  store.addMemory(U3D, '高分记忆', { importance: 90 })
  store.addMemory(U3D, '中分记忆甲', { importance: 20 })
  store.addMemory(U3D, '中分记忆乙', { importance: 20 })
  const fresh = store.addMemory(U3D, '刚写入的低分记忆', { importance: 10 })

  // 对照组：不传 protectIds —— 这条低分记忆就是最先被淘汰的那个
  const res = store.evictMemories(U3D, 2)
  check('触发淘汰', res.evicted.length, 2)
  check('无保护时刚写入的低分记忆会被淘汰', res.evicted.includes(fresh.id), true)
  check('高分记忆仍然保留', !!store.getMemory(U3D, store.listMemories(U3D).find(m => m.content === '高分记忆').id), true)
}

// ---------------------------------------------------------------------------
console.log('\n【8】使用痕迹：注入后打时间戳，衰减才有依据')
{
  const U4 = 'mem_test_u4'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U4, 'username_u4', 'scrypt$test$test', now)
  const m = store.addMemory(U4, '用户偏好用表格')
  check('更新条数正确', store.touchMemories(U4, [m.id]), 1)
  const row = store.getMemory(U4, m.id)
  check('last_used_at 已写入', row.lastUsedAt > 0, true)
  check('access_count 累加', row.accessCount, 1)
  store.touchMemories(U4, [m.id])
  check('再次使用 access_count 累加到 2', store.getMemory(U4, m.id).accessCount, 2)
  check('传入空列表不报错', store.touchMemories(U4, []), 0)
}

// ---------------------------------------------------------------------------
console.log('\n【9】历史清理：软取代的旧记录只留最近若干条')
{
  const U5 = 'mem_test_u5'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U5, 'username_u5', 'scrypt$test$test', now)
  for (let i = 0; i < 5; i++) {
    const old = store.addMemory(U5, `旧记忆${i}`)
    const neu = store.addMemory(U5, `新记忆${i}`)
    store.supersedeMemory(U5, old.id, neu.id)
  }
  const before = store.listMemories(U5, { includeSuperseded: true }).length
  check('历史共 10 条', before, 10)
  const pruned = store.pruneSuperseded(U5, 2)
  check('清理掉 3 条历史', pruned.length, 3)
  const after = store.listMemories(U5, { includeSuperseded: true }).length
  check('清理后共 7 条', after, 7)
  check('有效记忆一条没少', store.listActiveMemories(U5).length, 5)
}

// ---------------------------------------------------------------------------
console.log('\n【10】整用户清理')
{
  const U6 = 'mem_test_u6'
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(U6, 'username_u6', 'scrypt$test$test', now)
  store.addMemory(U6, '记忆A')
  store.addMemory(U6, '记忆B')
  check('删除返回条数', store.deleteByUser(U6), 2)
  check('删完为空', store.listActiveMemories(U6).length, 0)
  check('删空用户返回 0', store.deleteByUser('nobody'), 0)
}

// ---------------------------------------------------------------------------
console.log('\n【11】空 userId 的防御')
{
  check('addMemory 空 userId 不写', store.addMemory('', '内容').saved, false)
  check('list 空 userId 返回空数组', store.listMemories(''), [])
  check('getMemory 空 userId 返回 undefined', store.getMemory('', 1), undefined)
  check('touch 空 userId 返回 0', store.touchMemories('', [1]), 0)
}

// ---------------------------------------------------------------------------
console.log(`\n${'='.repeat(56)}`)
console.log(`总计 ${passed + failed} 条：通过 ${passed}，失败 ${failed}`)
if (failed) {
  console.log('\n失败明细：')
  failures.forEach(f => console.log('  - ' + f))
}
console.log('='.repeat(56))

// 清理临时库
try { fs.unlinkSync(process.env.APP_DB_FILE) } catch (_) { /* 忽略 */ }
process.exit(failed ? 1 : 0)
