/**
 * test-memory-hybrid.cjs —— 记忆混合检索 + 意图路由 + 自动抽取的离线验证
 *
 * 覆盖三块新增能力：
 *   1. 记忆专用 BM25 倒排（统计与文档索引隔离、缓存失效、精确标识符召回）
 *   2. RRF 融合（双路都命中 > 单路命中；保留 denseRank/bm25Rank 可观测）
 *   3. query 意图路由（纯函数：含标识符才开 BM25）+ pickTurnText（自动抽取取材）
 *
 * 不调 LLM：BM25/RRF/路由都是纯算法，embedding 走本地模型。
 * 运行：node test-memory-hybrid.cjs
 */
const path = require('path')
const fs = require('fs')
const os = require('os')

// 必须在设 APP_DATA_DIR 之前记下 transformers.js 的默认缓存目录：本机已下载的
// embedding 模型就在那里。否则 paths.js 的 UNIFIED 布局会把 MODEL_CACHE_DIR 指到
// 下面的临时空目录，hasLocalModel() 误判为 false → 退化成 bm25-only，
// 于是"向量+RRF 混合检索"这条主线根本没被测到（测试标题会名不副实）。
// 显式锁 TRANSFORMERS_CACHE 后，探测口径与 Dockerfile.offline 一致：都优先认这个变量。
try {
  const { env: tfEnv } = require('@xenova/transformers')
  if (tfEnv.cacheDir) process.env.TRANSFORMERS_CACHE = tfEnv.cacheDir
} catch { /* 没装 transformers 时交给被测模块自己降级 */ }

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mem-hybrid-'))
process.env.APP_DB_FILE = path.join(TMP, 'test.db')
process.env.APP_DATA_DIR = path.join(TMP, 'data')

// 保活：embedding worker 是 unref 的，短命脚本在 await 间隙若事件循环空了，
// 会被 worker 的 beforeExit 兜底逻辑提前结束（生产服务有 HTTP server 持有事件循环，不会有这问题）。
// 这个定时器刻意不 unref，main() 跑完后再清掉。
const keepAlive = setInterval(() => {}, 1000)
// 确保混合检索默认开启（不受外部 .env 影响）
process.env.MEMORY_HYBRID_SEARCH = '1'

const db = require('./db')
const store = require('./memory-store')
const vector = require('./memory-vector')
const context = require('./memory-context')
const auto = require('./memory-auto')
const local = require('./embedding-local')

let pass = 0
let fail = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}\n      期望：${JSON.stringify(expected)}\n      实际：${JSON.stringify(actual)}`) }
}
function section(title) { console.log(`\n===== ${title} =====`) }

const USER = 'hybrid_user'
db.prepare('INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
  .run(USER, USER, 'x', Date.now())

async function main() {
  section('0. 初始化与写入')
  await vector.initMemoryVectorStore()
  const facts = [
    { content: '用户叫小明，偏好简洁回答', category: 'preference', importance: 60 },
    { content: '用户的工号是 A10086', category: 'fact', importance: 70 },
    { content: '合同编号 HT-2026-001 已签', category: 'project', importance: 65 },
    { content: '用户对花生过敏', category: 'constraint', importance: 95 },
    { content: '用户喜欢用 TypeScript 写代码', category: 'skill', importance: 55 }
  ]
  for (const f of facts) {
    const saved = store.addMemory(USER, f.content, { category: f.category, importance: f.importance })
    if (saved.saved) {
      await vector.indexMemory(USER, { id: saved.id, content: f.content, category: f.category, importance: f.importance })
    }
  }

  section('1. BM25 倒排：按用户隔离，且只含有效记忆')
  const bm25 = await vector.getMemoryBm25Index(USER)
  check('语料条数 = 写入条数', bm25.docs.length, facts.length)
  check('df 表已构建', bm25.df.size > 0, true)
  // 缓存在"连续两次查同一用户"时复用；单条缓存被别的用户挤掉是预期行为
  const isolated = await vector.getMemoryBm25Index(USER)
  check('同用户连续查询复用缓存（同一对象）', isolated === bm25, true)
  const other = await vector.getMemoryBm25Index('someone_else')
  check('别人的语料为空（缓存已切换用户）', other.docs.length, 0)
  // 切回来要重建，但内容仍然正确
  const back = await vector.getMemoryBm25Index(USER)
  check('切回原用户语料仍正确', back.docs.length, facts.length)

  section('2. BM25 精确标识符召回：向量糊掉、BM25 命中')
  const kwHits = vector.memoryBm25Search(bm25, 'A10086', 5)
  check('BM25 命中工号那条', kwHits.length > 0 && kwHits[0].content.includes('A10086'), true)
  const kwHits2 = vector.memoryBm25Search(bm25, 'HT-2026-001', 5)
  check('BM25 命中合同编号那条', kwHits2.length > 0 && kwHits2[0].content.includes('HT-2026-001'), true)
  const kwNone = vector.memoryBm25Search(bm25, '完全无关的.query!', 5)
  check('无关查询无 BM25 命中', kwNone.length, 0)

  section('3. 缓存失效：删除后 BM25 不再召回')
  const workId = store.listMemories(USER).find(m => m.content.includes('A10086')).id
  store.deleteMemory(USER, workId)
  await vector.deleteMemoryVector(USER, workId)
  const bm25After = await vector.getMemoryBm25Index(USER)
  check('删除后语料条数减一', bm25After.docs.length, facts.length - 1)
  check('删除后 BM25 不再召回工号', vector.memoryBm25Search(bm25After, 'A10086', 5).length, 0)

  section('4. RRF 融合：双路都命中排在最前')
  const fused = vector.fuseMemoryRRF(
    [{ memoryId: 1, score: 0.8 }, { memoryId: 2, score: 0.6 }],
    [{ id: 2, score: 3.2 }, { id: 3, score: 2.1 }],
    3
  )
  check('双路命中的 id=2 排第一', fused[0].memoryId, 2)
  check('id=2 的 denseRank 有记录', fused[0].denseRank, 2)
  check('id=2 的 bm25Rank 有记录', fused[0].bm25Rank, 1)
  check('单路命中的分数不超过 0.5', fused[0].score <= 1 && fused[1].score <= 0.5, true)
  check('BM25 独家召回的 id=3 也在', fused.some(x => x.memoryId === 3), true)

  section('5. 意图路由：纯中文不开 BM25，含标识符才开')
  check('纯中文问句不开', context.shouldUseBm25('他叫什么名字'), false)
  check('含工号开', context.shouldUseBm25('A10086 是谁'), true)
  check('含合同编号开', context.shouldUseBm25('查一下 HT-2026-001'), true)
  check('含英文标识符开', context.shouldUseBm25('gpt-4o 是谁'), true)
  check('短英文不开（少于 3 位）', context.hasExactTokenSignal('hi'), false)
  check('纯数字也开', context.shouldUseBm25('订单 12345 状态'), true)

  section('6. 混合检索端到端：精确标识符能把目标记忆捞回 top1')
  const mixedHits = await vector.searchMemories(USER, '合同编号 HT-2026-001', 5, { useBm25: true })
  check('混合检索召回成功', mixedHits.length > 0, true)
  check('合同编号那条排第一', mixedHits[0]?.memoryId === store.listMemories(USER).find(m => m.content.includes('HT-2026')).id, true)
  check('结果带 bm25Rank 可观测', typeof mixedHits[0]?.bm25Rank === 'number', true)
  const pureHits = await vector.searchMemories(USER, '他偏好什么回答风格', 5, { useBm25: false })
  check('关掉 BM25 仍能召回', pureHits.length > 0, true)
  // bm25-only 模式（无本地模型/禁下载）下只有 BM25 一路，useBm25:false 无从降级，
  // 仍返回 BM25 结果并带 bm25Rank —— 这是设计的降级行为，不是 bug。
  // 只有在向量模式下，"纯向量结果不带 bm25Rank"这条断言才成立。
  if (local.getEmbeddingMode() === 'vector') {
    check('纯向量结果没有 bm25Rank', pureHits[0]?.bm25Rank === undefined, true)
  } else {
    check('bm25-only 降级：关 BM25 仍返回 BM25 结果', typeof pureHits[0]?.bm25Rank === 'number', true)
  }

  section('7. 自动抽取取材：只取本轮用户与助手正文')
  const turn = auto.pickTurnText([
    { role: 'user', content: '我叫小红，习惯用表格' },
    { role: 'assistant', content: '好的，以后用表格回答你' },
    { role: 'tool', content: '{"big":"json"}' }
  ])
  check('取到用户文本', turn.userText, '我叫小红，习惯用表格')
  check('取到助手文本', turn.assistantText, '好的，以后用表格回答你')

  section('8. 全局开关与短输入降噪（不调 LLM）')
  const shortTurn = await auto.autoExtractFromRun(USER, [{ role: 'user', content: '你好' }])
  check('短输入被跳过', shortTurn.skipped, true)
  check('短输入没有抽取', shortTurn.extracted, 0)

  section('9. 接线完整性：导入名必须与调用名一致（防重构漏改）')
  // 这条不是多余：抽 memory-write / memory-auto 时曾出现"导入 autoExtractFromRun、
  // 却调用 scheduleAutoExtract"的错，而调用点在 try/catch 里被吞掉，所有运行时测试都发现不了。
  const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8')
  const importMatch = indexSrc.match(/const \{ ([^}]+) \} = require\('\.\/memory-auto'\)/)
  check('index.js 导入了 memory-auto', !!importMatch, true)
  const importedNames = importMatch ? importMatch[1].split(',').map(s => s.trim()) : []
  const calledNames = [...indexSrc.matchAll(/\b(scheduleAutoExtract|autoExtractFromRun)\(/g)].map(m => m[1])
  check('所有调用名都在导入里', calledNames.every(n => importedNames.includes(n)), true)
  check('确实接了两个调用点（/agui 与 /v1）', calledNames.length, 2)
  check('scheduleAutoExtract 已导出', typeof auto.scheduleAutoExtract, 'function')

  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`)
  console.log('临时目录：' + TMP)
  clearInterval(keepAlive)
  process.exit(fail ? 1 : 0)
}

main().catch(err => {
  console.error('测试异常：', err)
  clearInterval(keepAlive)
  process.exit(1)
})
