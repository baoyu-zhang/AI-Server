/**
 * 回归测试：2026-11-29 代码体检发现的两个 P0 隔离问题。
 *
 * 这两个 bug 的共同特征是「看起来对、出事才发现」，而且普通用户请求就能触发：
 *   1. audit.js 缓存了第一次 prepare 的 statement，跨租户串库；
 *   2. reconcileIndex 单用户对账时删掉索引里所有"不在 wanted 里"的条目，
 *      把别人的记忆索引一起清掉。
 *
 * 都用独立 APP_DATA_DIR + 真实模块复现，不 mock、不推理。
 */
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-regression-'))
process.env.APP_DATA_DIR = tmp
process.env.EMBEDDING_MODE = 'bm25' // 不加载模型，索引写的是占位向量，够验证删除范围

let pass = 0
function check(label, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✓ ${label}`) }
  else { console.error(`  ✗ ${label} ${detail}`); process.exitCode = 1 }
}

async function main() {
  const tenant = require('./tenant')
  const db = require('./db')
  const audit = require('./audit')

  console.log('\n【1】审计写入必须落在当前租户库')
  tenant.createTenant({ id: 'acme-r', name: 'Acme Regression' })
  await tenant.runWithTenant('default', async () => {
    audit.recordAudit({ action: 'reg.default', userId: 'u1' })
  })
  await tenant.runWithTenant('acme-r', async () => {
    audit.recordAudit({ action: 'reg.acme', userId: 'u2' })
  })

  const defaultActions = db.getDefault().prepare('SELECT action FROM audit_log').all().map(r => r.action)
  const acmeDb = db.getForTenant('acme-r')
  const acmeActions = acmeDb.prepare('SELECT action FROM audit_log').all().map(r => r.action)
  check('acme 的审计只落在 acme 库', acmeActions.includes('reg.acme') && !acmeActions.includes('reg.default'),
    `实际 ${JSON.stringify(acmeActions)}`)
  check('default 库只有自己的审计', defaultActions.includes('reg.default') && !defaultActions.includes('reg.acme'),
    `实际 ${JSON.stringify(defaultActions)}`)
  // 再加一条，确认 statement 没有被第二次调用复用成别的库
  await tenant.runWithTenant('acme-r', async () => {
    audit.recordAudit({ action: 'reg.acme2', userId: 'u2' })
  })
  check('acme 连续两次写入仍都在自己库',
    acmeDb.prepare("SELECT count(*) c FROM audit_log WHERE action LIKE 'reg.acme%'").get().c === 2)

  console.log('\n【2】单用户对账不能删别人的记忆索引')
  const mv = require('./memory-vector')
  await mv.initMemoryVectorStore()
  await mv.indexMemory('u1', { id: 101, content: '用户一喜欢篮球', category: '偏好' })
  await mv.indexMemory('u2', { id: 201, content: '用户二喜欢咖啡', category: '偏好' })
  await mv.indexMemory('u2', { id: 202, content: '用户二住在上海', category: '事实' })
  const before = await mv.getMemoryIndexStats()
  check('对账前三个用户的索引都在', before.total === 3 && before.byUser.u2 === 2, JSON.stringify(before))

  const result = await mv.reconcileIndex('u1', [
    { id: 101, content: '用户一喜欢篮球', userId: 'u1', category: '偏好' }
  ])
  const after = await mv.getMemoryIndexStats()
  check('u1 对账不删 u2 的条目', after.total === 3 && after.byUser.u2 === 2,
    `结果 ${JSON.stringify(result)} 状态 ${JSON.stringify(after)}`)
  check('u1 对账没有误删计数', result.removed === 0, `removed=${result.removed}`)

  // 全量对账（不传 userId）仍应清理孤儿条目，不能因为加了范围限制就失效
  const all = await mv.reconcileIndex(null, [
    { id: 101, content: '用户一喜欢篮球', userId: 'u1' },
    { id: 201, content: '用户二喜欢咖啡', userId: 'u2' },
    { id: 202, content: '用户二住在上海', userId: 'u2' }
  ])
  check('全量对账仍能正常工作', all.removed === 0 && all.indexed === 0, JSON.stringify(all))

  console.log(`\n通过 ${pass} 项`)
}

main()
  .catch(err => { console.error('测试异常:', err); process.exitCode = 1 })
  .finally(() => {
    try { require('./db').closeAll?.() } catch { /* 关库失败不影响测试结论 */ }
    fs.rmSync(tmp, { recursive: true, force: true })
  })
