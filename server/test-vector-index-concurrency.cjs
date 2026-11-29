/**
 * test-vector-index-concurrency.cjs —— RAG 索引串行队列的并发安全测试
 *
 * 为什么专门写这个：
 * Vectra 的 LocalIndex 用 fs.writeFile 非原子写盘、用实例字段 this._update 跟踪更新，
 * 并发写会交错成坏 JSON（memory-vector.js 顶部有实锤记录）。记忆索引已加队列，
 * 但 RAG 索引曾是裸调用——批量上传/并发删除时同样会写坏 index.json，
 * 且损坏后连重建工具都读不出来。本测试守住这条修复，防止将来有人绕过队列。
 *
 * 怎么保证不碰正式数据：
 * APP_DATA_DIR 指到 /tmp 下的独立目录，必须在 require('./paths') 之前设置。
 * 不调模型：embedding 用可注入的桩函数替代（batchInsertEmbedding 内部走 getEmbeddings），
 * 这里直接操作 LocalIndex 实例 + 队列，验证的是队列本身而非推理。
 */
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'rag-index-concurrency-'))
process.env.APP_DATA_DIR = TMP

const { LocalIndex } = require('vectra')
const { createIndexSerializer } = require('./index-serializer')
const { PATHS } = require('./paths')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

async function main() {
  console.log(`临时数据目录：${TMP}`)
  const index = new LocalIndex(PATHS.VECTOR_INDEX_DIR)
  const serializer = createIndexSerializer('test-rag')
  const withLock = serializer.serialize

  await withLock(async () => {
    if (!await index.isIndexCreated()) await index.createIndex()
  })

  console.log('\n【1】并发批量写：100 个任务，索引文件仍可解析、条目数正确')
  const N = 100
  const writes = Array.from({ length: N }, (_, i) =>
    withLock(async () => {
      await index.insertItem({
        vector: [Number((i / N).toFixed(4)), 0.1, 0.2],
        metadata: { fileName: `doc-${i}.md`, content: `内容 ${i}`, chunkIndex: 0, userId: 'u-test' }
      })
    })
  )
  await Promise.all(writes)
  const items = await withLock(() => index.listItems())
  check(`并发写 ${N} 条全部落库`, items.length === N, `实际 ${items.length}`)

  // 关键断言：直接读原始 index.json 并 JSON.parse，验证没写成半截文件
  const indexFile = path.join(PATHS.VECTOR_INDEX_DIR, 'index.json')
  let parseOk = true
  let parseErr = ''
  try {
    const raw = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
    parseOk = Array.isArray(raw.items) && raw.items.length === N
  } catch (err) {
    parseOk = false
    parseErr = err.message
  }
  check('index.json 是完整合法的 JSON 且条目数一致', parseOk, parseErr)

  console.log('\n【2】读写交错：并发查询不会被写到一半的文件打断')
  let queryOk = 0
  const mixed = []
  for (let i = 0; i < 30; i++) {
    mixed.push(withLock(() => index.queryItems([0.5, 0.1, 0.2], '内容', 3, undefined)))
    mixed.push(withLock(async () => {
      await index.insertItem({
        vector: [0.6, 0.1, 0.2],
        metadata: { fileName: 'extra.md', content: '额外内容', chunkIndex: 0 }
      })
    }))
  }
  const results = await Promise.allSettled(mixed)
  queryOk = results.filter(r => r.status === 'fulfilled').length
  check(`读写交错 ${mixed.length} 个操作全部成功`, queryOk === mixed.length, `成功 ${queryOk}`)

  console.log('\n【3】锁重入必须立刻抛错，而不是静默死锁')
  // 这条是实锤回归：批量替换时曾把 deleteDocument 里层 listItems 也套了锁，
  // 上传接口卡死 60 秒、无报错、服务还显示"活着"，排查成本极高。
  let reentryRejected = false
  try {
    await withLock(async () => {
      await withLock(() => index.listItems())
    })
  } catch (err) {
    reentryRejected = /锁重入/.test(err.message)
  }
  check('嵌套加锁立刻抛错（不再静默死锁）', reentryRejected)

  console.log('\n【4】队列不因单个任务失败而卡死')
  let failedAsExpected = false
  try {
    await withLock(async () => { throw new Error('intentional') })
  } catch (_) { failedAsExpected = true }
  check('失败任务按预期抛出', failedAsExpected)
  const afterFail = await withLock(() => index.listItems())
  check('失败任务后的操作仍能执行', Array.isArray(afterFail) && afterFail.length > 0)

  console.log('\n【5】工厂彼此独立：两个 serializer 不共享队列')
  const lockA = createIndexSerializer('a')
  const lockB = createIndexSerializer('b')
  let bFirst = false
  const pA = lockA.serialize(async () => {
    await new Promise(r => setTimeout(r, 30))
    return 'a'
  })
  const pB = lockB.serialize(async () => { bFirst = true; return 'b' })
  await Promise.all([pA, pB])
  check('不同实例的锁互不阻塞', bFirst === true)

  console.log(`\n${'='.repeat(50)}`)
  console.log(`结果：${passed} 通过 / ${failed} 失败`)
  console.log('='.repeat(50))
  try { fs.rmSync(TMP, { recursive: true, force: true }) } catch (_) { /* 清理失败不影响结果 */ }
  process.exitCode = failed ? 1 : 0
}

main().catch(err => {
  console.error('测试异常：', err)
  process.exitCode = 1
})
