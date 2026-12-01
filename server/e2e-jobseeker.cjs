/**
 * e2e-jobseeker.cjs —— 求职场景端到端验证（隔离库，不碰正式简历与业务记录）
 *
 * 走的是真实链路：文档切块入库 → 从索引读全文 → 模型生成 → 代码闸门校验 → JSON 落盘。
 * 不用 mock 模型，因为要验证的正是"模型输出被不信任地校验"这件事。
 *
 * 用法：node e2e-jobseeker.cjs
 */
process.env.APP_DATA_DIR = '/tmp/e2e-jobseeker'
process.env.JOBSEEKER_STORE_FILE = '/tmp/e2e-jobseeker/jobseeker.json'
process.env.SCENARIO = 'jobseeker'

const fs = require('node:fs')
fs.rmSync('/tmp/e2e-jobseeker', { recursive: true, force: true })
fs.mkdirSync('/tmp/e2e-jobseeker', { recursive: true })

const { batchInsertEmbedding, initVectorStore } = require('./rag-vector')
const coach = require('./scenario-tools/jobseeker/resume-coach')
const store = require('./scenario-tools/jobseeker/jobseeker-store')

const USER = 'e2e-user'
const RESUME = '我负责 AI 应用后端开发，使用 Node.js 与 Express 搭建服务。项目里实现了知识库文档问答，把 PDF 和 Word 解析成文本后切片入库，检索时混合向量与关键词两路结果。我写了简历评分工具，按四个维度给候选人打分，并把模型摘录的证据与简历原文逐字核对。服务支持多租户，每个租户使用独立的 SQLite 文件，通过异步上下文按用户路由。我用 Docker 做了离线交付，客户内网完全不出网时也能运行。'
const JD = '招聘 AI 应用开发工程师。要求：三年以上 Node.js 服务端经验，熟悉 Express 或同类框架；有 RAG 检索增强生成落地经验，能讲清切块、检索与证据校验；了解 Docker 部署与私有化交付；有结构化输出与反幻觉设计经验优先。'

function brief(text, max = 500) {
  return String(text || '').replace(/\n/g, ' ').slice(0, max)
}

async function main() {
  console.log('[1/5] 初始化索引并灌入测试材料')
  await initVectorStore()
  await batchInsertEmbedding([RESUME], 'e2e-resume.md', {
    docType: 'resume', candidateId: 'me', userId: USER
  })
  await batchInsertEmbedding([JD], 'e2e-jd.md', {
    docType: 'jd', jobId: 'ai-dev', userId: USER
  })

  console.log('[2/5] 从索引读全文（验证材料真的落进去了）')
  const rows = await coach.readMaterial({ field: 'candidateId', value: 'me', userId: USER })
  if (!rows.length) throw new Error('简历没有入库')
  console.log(`  简历 ${rows.length} 段 / ${rows[0].content.length} 字`)

  console.log('[3/5] 诊断简历')
  const diag = await coach.diagnose({ candidateId: 'me', jobId: 'ai-dev', userId: USER })
  if (!diag.ok) throw new Error(`诊断失败：${diag.text}`)
  console.log(`  诊断 ${diag.items.length} 条，拦截 ${diag.rejected.length} 条`)
  console.log('  ' + brief(diag.text))

  console.log('[4/5] 生成改写草稿')
  const draft = await coach.rewriteResumeForJD({ candidateId: 'me', jobId: 'ai-dev', userId: USER, focus: '技术栈与项目证据' })
  if (!draft.ok) throw new Error(`改写失败：${draft.text}`)
  console.log(`  改写 ${draft.items.length} 条，拦截 ${draft.rejected.length} 条，待确认 ${draft.needsConfirm.length} 条`)
  console.log('  ' + brief(draft.text))

  console.log('[5/5] 出题 → 答题 → 反馈')
  const qs = await coach.generateInterviewQuestions({ candidateId: 'me', jobId: 'ai-dev', userId: USER, count: 6 })
  if (!qs.ok) throw new Error(`出题失败：${qs.text}`)
  console.log(`  出题 ${qs.items.length} 题，拦截 ${qs.rejected.length} 题`)
  console.log('  ' + brief(qs.text))
  const first = qs.items[0]
  if (!first) throw new Error('没有可用题目')
  const ev = await coach.evaluateAnswer({
    questionSetId: qs.questionSetId,
    questionId: first.id,
    answer: '我用 Node.js 做过 RAG 问答，文档切片后同时用向量和 BM25 检索，再把结果融合。模型给出的证据我会和原文逐字核对，对不上就把这一项降为 0。',
    userId: USER
  })
  if (!ev.ok) throw new Error(`答题反馈失败：${ev.text}`)
  console.log(`  得分 ${ev.score}，证据校验 ${ev.evidenceOk ? '通过' : '未通过'}`)
  console.log('  ' + brief(ev.text))

  const all = await store.listPractices(USER)
  if (!all.length) throw new Error('练习记录没有落盘')
  console.log(`\n端到端通过：诊断 ${diag.items.length} / 改写 ${draft.items.length} / 题目 ${qs.items.length} / 练习 ${all.length} 条记录已落盘`)
}

main().catch(err => {
  console.error('端到端失败：', err)
  process.exitCode = 1
})
