/**
 * test-pagination.cjs —— 分页助手 + 审计分页查询的测试（不碰正式数据）
 *
 * npm test 第 15 项。三个风险点：
 *   ① 参数夹紧：非法/越界 page、pageSize 不产生越界 LIMIT/OFFSET（防 ?pageSize=10^9）；
 *   ② 页元信息数学：totalPages / hasMore 的边界（整除页、空表）；
 *   ③ OFFSET 分页的稳定性前提：同毫秒多条记录必须有 id tiebreaker，否则翻页丢/重。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-pagination'

const assert = require('node:assert')
const fs = require('node:fs')
fs.rmSync('/tmp/test-pagination', { recursive: true, force: true })
fs.mkdirSync('/tmp/test-pagination', { recursive: true })

const { parsePageQuery, pageMeta } = require('./pagination')

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (err) {
    console.error(`  ✗ ${name}`)
    console.error(err)
    process.exit(1)
  }
}

console.log('== A. parsePageQuery 参数夹紧 ==')

check('正常参数透传', () => {
  const r = parsePageQuery({ page: '3', pageSize: '20' })
  assert.deepStrictEqual(r, { page: 3, pageSize: 20, offset: 40 })
})

check('缺省回默认值（page=1，默认每页 20）', () => {
  assert.deepStrictEqual(parsePageQuery({}), { page: 1, pageSize: 20, offset: 0 })
})

check('非数字 / 负数 / 小数页码回默认或向下取整', () => {
  assert.strictEqual(parsePageQuery({ page: 'abc' }).page, 1)
  assert.strictEqual(parsePageQuery({ page: '-2' }).page, 1)
  assert.strictEqual(parsePageQuery({ page: '2.9' }).page, 2, '小数页向下取整，不产生模糊 offset')
})

check('pageSize 越上限被夹紧（防 ?pageSize=10^9 拉爆内存）', () => {
  assert.strictEqual(parsePageQuery({ pageSize: '999999' }).pageSize, 100)
  assert.strictEqual(parsePageQuery({ pageSize: '0' }).pageSize, 20)
  assert.strictEqual(parsePageQuery({ pageSize: '-5' }).pageSize, 20)
})

check('自定义 defaultSize/maxSize 生效', () => {
  const r = parsePageQuery({ pageSize: '500' }, { defaultSize: 10, maxSize: 50 })
  assert.strictEqual(r.pageSize, 50)
})

console.log('== B. pageMeta 页元信息 ==')

check('整除页：total=40, pageSize=20 → 2 页，第 1 页 hasMore=true', () => {
  assert.deepStrictEqual(pageMeta(40, 1, 20), { page: 1, pageSize: 20, total: 40, totalPages: 2, hasMore: true })
  assert.strictEqual(pageMeta(40, 2, 20).hasMore, false)
})

check('非整除页：total=45, pageSize=20 → 3 页（向上取整）', () => {
  assert.strictEqual(pageMeta(45, 3, 20).totalPages, 3)
  assert.strictEqual(pageMeta(45, 3, 20).hasMore, false)
})

check('空表：total=0 → totalPages=0、hasMore=false（不该出现第 1/0 页）', () => {
  assert.deepStrictEqual(pageMeta(0, 1, 20).totalPages, 0)
  assert.strictEqual(pageMeta(0, 1, 20).hasMore, false)
})

check('非法 total（undefined/负数）按 0 兜底', () => {
  assert.strictEqual(pageMeta(undefined, 1, 20).total, 0)
  assert.strictEqual(pageMeta(-5, 1, 20).total, 0)
})

console.log('== C. 审计分页 SQL（临时库集成）==')

const db = require('./db')
const { recordAudit, listAuditPage } = require('./audit')

// 造 25 条同一 userId 的审计。recordAudit 内部用 Date.now()——同毫秒多条是必然现象，
// 正好用来验证 tiebreaker：没有 id DESC 兜底的话翻页就丢/重。
const UID = 'u-page-test'
for (let i = 1; i <= 25; i++) {
  recordAudit({ userId: UID, username: 'page-tester', actor: 'page-tester', action: `test.audit.${i}`, target: `t${i}` })
}

check('COUNT 与逐页 LIMIT/OFFSET 的 total 一致', () => {
  const p1 = listAuditPage(UID, 'page-tester', 0, 10)
  assert.strictEqual(p1.total, 25)
  const p3 = listAuditPage(UID, 'page-tester', 20, 10)
  assert.strictEqual(p3.rows.length, 5, '末页只余 5 条')
})

check('三页拼起来 = 全量 25 条，不丢不重', () => {
  const ids = []
  for (const off of [0, 10, 20]) {
    for (const row of listAuditPage(UID, 'page-tester', off, 10).rows) ids.push(row.id)
  }
  assert.strictEqual(new Set(ids).size, 25, `去重后应为 25，实际 ${new Set(ids).size}`)
  assert.strictEqual(ids.length, 25)
})

check('排序与 listAudit（limit 版）逐字一致：同为时间+id 双键倒序', () => {
  const { listAudit } = require('./audit')
  const pageAll = []
  for (const off of [0, 10, 20]) pageAll.push(...listAuditPage(UID, 'page-tester', off, 10).rows.map(r => r.action))
  const limitAll = listAudit(UID, 'page-tester', 200).map(r => r.action)
  assert.deepStrictEqual(pageAll, limitAll, '分页模式与旧 limit 模式必须是同一套排序口径')
})

check('可见性口径不变：别人的记录查不到', () => {
  recordAudit({ userId: 'u-other', actor: 'other-guy', action: 'test.audit.other' })
  const { total } = listAuditPage(UID, 'page-tester', 0, 10)
  assert.strictEqual(total, 25, '他人记录不得计入我的分页 total')
})

console.log(`\n✅ pagination 测试通过：${passed} 项`)
