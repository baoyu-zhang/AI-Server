#!/usr/bin/env node
/**
 * eval-rag.cjs —— RAG 检索效果基线评测（黄金问答集）
 *
 * 这是什么：
 *   把 eval/corpus/ 下的 6 篇真实语料灌进临时向量库，用 eval/golden-qa.json 的
 *   36 条黄金问答逐条检索，统计三个指标并输出基线报告 eval/baseline-report.json。
 *
 * 为什么不用 RAGAS：
 *   RAGAS 要调 LLM 生成评测，内网环境不稳定、也没法给「检索召回」一个确定性数字。
 *   这里只测检索层（向量+BM25+RRF），用规则断言——同样的语料和 query 永远得到
 *   同样的分数，才能当基线用。想上 rerank/换 embedding 时，跑前后两次对比即可。
 *
 * 三个指标（每条 case）：
 *   hit    —— expectDoc 是否命中 topK（ fileName 精确匹配）
 *   anchor —— expectAnchors 里有多少在 topK 片段内容里逐字出现
 *   noise  —— expectNoise 里的词是否误入 topK（串文档）
 *
 * 双模式：
 *   有本地 embedding 模型（eval/../model-cache 或 ~/.cache）→ 真实双路检索；
 *   无模型且禁止联网 → embedding-local 自动降级 bm25-only，报告里标明 mode。
 *   两种模式跑出的分数不可直接比较，报告里分别记录。
 *
 * 运行：
 *   node eval/eval-rag.cjs                    # 跑全量并写报告
 *   node eval/eval-rag.cjs --fail-under 0.6   # 附加门禁：整体命中率低于阈值则退出码 1
 *   EVAL_TOPK=5 node eval/eval-rag.cjs        # 自定义 topK（默认 5）
 *
 * 注意：本脚本自己设置 APP_DATA_DIR 到临时目录，跑完即删，绝不碰真实数据。
 */

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')

// —— 在 require 任何服务端模块之前，先把数据目录钉到临时位置 ——
const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-eval-rag-'))
process.env.APP_DATA_DIR = DATA_DIR
// 本地模型缓存：优先用项目随包预下载的 model-cache（离线可用）
const MODEL_CACHE = path.join(__dirname, '..', 'model-cache')
if (fs.existsSync(MODEL_CACHE) && !process.env.TRANSFORMERS_CACHE) {
  process.env.TRANSFORMERS_CACHE = MODEL_CACHE
}
process.env.LOG_TO_FILE = '0'

const EVAL_DIR = __dirname
const CORPUS_DIR = path.join(EVAL_DIR, 'corpus')
const QA_FILE = path.join(EVAL_DIR, 'golden-qa.json')
const REPORT_FILE = path.join(EVAL_DIR, 'baseline-report.json')
const TOPK = Math.max(1, Number(process.env.EVAL_TOPK || 5))

const { cleanText, splitTextIntoChunks } = require('../server/rag-utils')
const rag = require('../server/rag-vector')

// 解析 --fail-under
const failUnderIdx = process.argv.indexOf('--fail-under')
const FAIL_UNDER = failUnderIdx >= 0 ? Number(process.argv[failUnderIdx + 1]) : null

function log(...args) { console.log(...args) }

async function main() {
  const qa = JSON.parse(fs.readFileSync(QA_FILE, 'utf8'))
  const corpusFiles = qa.meta.corpus
  const EVAL_USER = 'eval-user'

  // ① 灌语料：cleanText → splitTextIntoChunks → batchInsertEmbedding
  log(`\n═══ RAG 检索基线评测 ═══`)
  log(`语料 ${corpusFiles.length} 篇 / 问答 ${qa.cases.length} 条 / topK=${TOPK}`)

  // 必须先建索引：LocalIndex 首次使用要求 createIndex，否则 query/insert 都报 "Index does not exist"
  await rag.initVectorStore()
  let totalChunks = 0
  for (const file of corpusFiles) {
    const fp = path.join(CORPUS_DIR, file)
    const raw = fs.readFileSync(fp, 'utf8')
    const text = cleanText(raw)
    const chunks = splitTextIntoChunks(text, 800, 150)
    await rag.batchInsertEmbedding(chunks, file, { docType: 'eval', userId: EVAL_USER })
    totalChunks += chunks.length
    log(`  + ${file}: ${chunks.length} 段`)
  }
  log(`入库完成，共 ${totalChunks} 段\n`)

  const mode = rag.getEmbeddingMode()
  log(`检索模式: ${rag.describeEmbeddingMode()}\n`)

  // ② 逐条检索 + 断言
  const results = []
  for (const c of qa.cases) {
    const hits = await rag.searchVector(c.query, TOPK, undefined, EVAL_USER)
    const fileNames = hits.map(h => h.fileName || '')
    const top1Content = hits[0]?.content || ''

    const hitOk = c.expectDoc ? fileNames.includes(c.expectDoc) : null
    // 锚点必须在「期望文档」的片段里命中——否则答案证据来自错误文档，命中也算错。
    // expectDoc=null 的跨文档聚合题（X02/X04）没有单一归属文档，才退到整个 topK 拼接。
    const anchorScope = c.expectDoc
      ? hits.filter(h => h.fileName === c.expectDoc).map(h => h.content || '').join('\n')
      : hits.map(h => h.content || '').join('\n')
    const anchorsTotal = c.expectAnchors.length
    const anchorsHit = c.expectAnchors.filter(a => anchorScope.includes(a)).length
    const anchorRatio = anchorsTotal ? anchorsHit / anchorsTotal : null
    // 干扰项只看 top1：topK=5 召回多文档是正常行为，要求整个 topK 不含某个词过严；
    // 真正要防的是「问 A 文档的事，B 文档冲到第一位」——即排序被串文档抢占首位。
    const noiseHits = c.expectNoise.filter(n => top1Content.includes(n))
    const noiseOk = noiseHits.length === 0

    // 边界用例（expectDoc=null）：期望锚点少、无强证据；不强制命中某文档
    let pass
    if (c.type === 'boundary') {
      pass = noiseOk && anchorsHit === 0
    } else if (c.expectDoc) {
      pass = hitOk && (anchorRatio === null || anchorRatio >= 0.5) && noiseOk
    } else {
      pass = (anchorRatio === null || anchorRatio >= 0.5) && noiseOk
    }

    results.push({
      id: c.id, scene: c.scene, type: c.type, query: c.query,
      hit: hitOk, anchors: `${anchorsHit}/${anchorsTotal}`, anchorRatio,
      noiseOk, noiseHits, pass,
      top1Doc: hits[0]?.fileName || null,
      topFiles: fileNames.slice(0, 3),
      note: c.note || ''
    })
  }

  // ③ 汇总
  const judged = results.filter(r => r.hit !== null)
  const hitCount = judged.filter(r => r.hit).length
  const hitRate = judged.length ? hitCount / judged.length : 0
  const anchorCases = results.filter(r => r.anchorRatio !== null)
  const avgAnchor = anchorCases.length
    ? anchorCases.reduce((s, r) => s + r.anchorRatio, 0) / anchorCases.length : 0
  const noiseOkCount = results.filter(r => r.noiseOk).length
  const noiseRate = results.length ? noiseOkCount / results.length : 0
  const passedCount = results.filter(r => r.pass).length
  const overall = results.length ? passedCount / results.length : 0

  const byScene = {}
  for (const r of results) {
    byScene[r.scene] ||= { total: 0, pass: 0 }
    byScene[r.scene].total++
    if (r.pass) byScene[r.scene].pass++
  }

  const report = {
    generatedAt: new Date().toISOString(),
    version: qa.meta.version,
    mode: typeof mode === 'string' ? mode : String(mode),
    modeDesc: rag.describeEmbeddingMode(),
    topK: TOPK,
    corpus: corpusFiles,
    totalChunks,
    summary: {
      totalCases: results.length,
      passCount: passedCount,
      overall: Number(overall.toFixed(4)),
      judgedHitCases: judged.length,
      hitCount,
      hitRate: Number(hitRate.toFixed(4)),
      avgAnchorCoverage: Number(avgAnchor.toFixed(4)),
      noiseCleanRate: Number(noiseRate.toFixed(4))
    },
    byScene: Object.fromEntries(Object.entries(byScene).map(([k, v]) =>
      [k, { ...v, rate: Number((v.pass / v.total).toFixed(4)) }])),
    cases: results
  }
  fs.writeFileSync(REPORT_FILE, JSON.stringify(report, null, 2) + '\n', 'utf8')

  // ④ 控制台摘要
  log(`═══ 结果 ═══`)
  log(`整体通过   ${passedCount}/${results.length} = ${(overall * 100).toFixed(1)}%`)
  log(`文档命中   ${hitCount}/${judged.length} = ${(hitRate * 100).toFixed(1)}%  （有 expectDoc 的用例）`)
  log(`锚点覆盖   ${(avgAnchor * 100).toFixed(1)}%  （答案证据平均命中比例）`)
  log(`无串文档   ${noiseOkCount}/${results.length} = ${(noiseRate * 100).toFixed(1)}%`)
  log(`\n分场景:`)
  for (const [scene, v] of Object.entries(byScene)) {
    log(`  ${scene.padEnd(14)} ${v.pass}/${v.total} = ${(v.pass / v.total * 100).toFixed(1)}%`)
  }
  const failed = results.filter(r => !r.pass)
  if (failed.length) {
    log(`\n未通过 ${failed.length} 条:`)
    for (const r of failed) {
      log(`  ✗ ${r.id} [${r.type}] ${r.query}`)
      log(`      hit=${r.hit} anchors=${r.anchors} top1Noise=${r.noiseOk ? 'ok' : r.noiseHits.join(',')} top1=${r.top1Doc}`)
    }
  }
  log(`\n报告已写入: ${REPORT_FILE}`)
  log(`检索模式:   ${report.modeDesc}`)

  // 清理临时数据目录
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }

  if (FAIL_UNDER !== null && overall < FAIL_UNDER) {
    console.error(`\n❌ 整体通过率 ${(overall * 100).toFixed(1)}% 低于阈值 ${(FAIL_UNDER * 100).toFixed(0)}%`)
    process.exitCode = 1
  }
}

main().catch(err => {
  console.error('评测异常:', err)
  try { fs.rmSync(DATA_DIR, { recursive: true, force: true }) } catch { /* ignore */ }
  process.exitCode = 1
})
