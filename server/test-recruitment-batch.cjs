/**
 * test-recruitment-batch.cjs —— 招聘场景批量评估、榜单与评分历史回归
 *
 * 数据隔离：在任何业务 require 之前把 APP_DATA_DIR 和 CANDIDATES_STORE_FILE
 * 指到 /tmp 的测试专用目录，绝碰不到正式候选人表。
 *
 * 为什么要专门测批量：单人评分早就能跑，批量是"几十次模型调用"的编排层，
 * 出错形态和单人完全不同——一个失败拖垮整批、并发打满网关、重复点击重复花钱、
 * userId 串号改到别人名下。这些都不能靠肉眼点界面验收。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-recruitment'
process.env.CANDIDATES_STORE_FILE = process.env.CANDIDATES_STORE_FILE || '/tmp/test-recruitment/candidates.json'

const fs = require('node:fs')
fs.rmSync('/tmp/test-recruitment', { recursive: true, force: true })
fs.mkdirSync('/tmp/test-recruitment', { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ---- 假数据：向量库只决定"谁有简历"，状态/分数仍由真实 store 管理 ----
const fakeResumes = [
  { key: 'c1', fileName: '张三.pdf', jobId: 'JD-1', chunkCount: 4 },
  { key: 'c2', fileName: '李四.pdf', jobId: 'JD-1', chunkCount: 3 },
  { key: 'c3', fileName: '王五.pdf', jobId: 'JD-1', chunkCount: 2 },
  { key: 'c4', fileName: '赵六.pdf', jobId: 'JD-1', chunkCount: 5 },
  { key: 'c5', fileName: '孙七.pdf', jobId: 'JD-2', chunkCount: 3 }
]
const SCORES = { c1: 82, c2: 71, c4: 64 }
let active = 0
let maxActive = 0
let throwFor = ''

async function fakeScore({ candidateId, jobId }) {
  active++
  maxActive = Math.max(maxActive, active)
  await new Promise(resolve => setTimeout(resolve, 5))
  active--
  if (candidateId === throwFor) throw new Error('模型网关超时')
  if (candidateId === 'c3') {
    return { ok: false, text: '知识库中没有找到候选人「c3」的简历' }
  }
  const score = SCORES[candidateId] ?? 60
  return {
    ok: true,
    candidateId,
    jobId,
    score,
    rawScore: score,
    verdict: score >= 75 ? '推荐面试' : '观望',
    gate: { passed: true, raw: '' },
    dimensions: [
      { key: 'stack', label: '技术栈', weight: 25, level: 2, evidence: 'Node.js', reason: '' },
      { key: 'experience', label: '项目经验', weight: 30, level: 1, evidence: '订单系统', reason: '' },
      { key: 'complexity', label: '复杂度', weight: 25, level: 1, evidence: '高并发', reason: '' },
      { key: 'domain', label: '领域匹配', weight: 20, level: 2, evidence: '电商', reason: '' }
    ],
    missingEvidence: []
  }
}

// 在 require 业务模块之前替换两个外部依赖：评分要花真钱、向量库要读磁盘，
// 批量编排本身才是这次测试的对象。
function mockModule(relativePath, exports) {
  const resolved = require.resolve(relativePath)
  require.cache[resolved] = {
    id: resolved,
    filename: resolved,
    loaded: true,
    exports,
    children: [],
    paths: []
  }
}
mockModule('./score-resume', {
  scoreResumeAgainstJD: fakeScore,
  RUBRIC: {},
  verifyEvidence: () => true,
  inventedNumbers: () => []
})
mockModule('./rag-vector', {
  getCandidates: async () => fakeResumes,
  getJobs: async () => [],
  searchVector: async () => []
})

async function main() {
  const store = require('./candidates-store')
  const plugin = require('./scenario-tools/recruitment')

  console.log('\n【1】评分明细与历史：重评不覆盖，userId 不串号')
  const dimensions = [
    { key: 'stack', label: '技术栈', weight: 25, level: 2, evidence: 'Node.js', reason: '' },
    { key: 'experience', label: '项目经验', weight: 30, level: 1, evidence: '订单系统', reason: '' },
    { key: 'complexity', label: '复杂度', weight: 25, level: 1, evidence: '高并发', reason: '' },
    { key: 'domain', label: '领域匹配', weight: 20, level: 2, evidence: '电商', reason: '' }
  ]
  await store.recordScore('c1', {
    score: 70, verdict: '观望', jobId: 'JD-1', rawScore: 70,
    dimensions, gate: { passed: true }, source: 'single'
  }, 'u1')
  await store.recordScore('c1', {
    score: 82, verdict: '推荐面试', jobId: 'JD-1', rawScore: 82,
    dimensions, gate: { passed: false }, source: 'batch'
  }, 'u1')
  const c1 = await store.getCandidate('c1', 'u1')
  check('历史追加两条且顺序正确', c1.scoreHistory?.length === 2 && c1.scoreHistory[0].score === 70 && c1.scoreHistory[1].score === 82)
  check('最近分与结论更新', c1.lastScore === 82 && c1.lastVerdict === '推荐面试')
  check('四维明细已持久化', c1.lastDimensions?.length === 4 && c1.lastDimensions[0].points === 25)
  check('门槛结论随历史保留', c1.scoreHistory[1].gate?.passed === false && c1.lastGate?.passed === false)
  check('批量与单人来源可区分', c1.scoreHistory[0].source === 'single' && c1.scoreHistory[1].source === 'batch')
  check('别人名下查不到该候选人', (await store.getCandidate('c1', 'u2')) === null)
  check('失败分支不写评分历史', await store.recordScore('cX', { verdict: '材料缺失' }, 'u1').then(r => !r.scoreHistory))

  // 历史封顶：长周期反复重评不能让 candidates.json 无限膨胀
  for (let i = 0; i < store.SCORE_HISTORY_LIMIT + 3; i++) {
    await store.recordScore('cCap', { score: i, verdict: '测试', jobId: 'JD-1' }, 'u1')
  }
  check('评分历史条数封顶', (await store.getCandidate('cCap', 'u1')).scoreHistory.length === store.SCORE_HISTORY_LIMIT)

  console.log('\n【2】批量榜单：按岗位筛选、幂等跳过、失败隔离、并发受限')
  for (const resume of fakeResumes) {
    await store.upsertCandidate({ candidateId: resume.key, fileName: resume.fileName, jobId: resume.jobId, userId: 'u1' })
  }
  // c2 已有分数：默认应跳过，不重复花钱；c1 的历史上面已写过，也应跳过
  await store.recordScore('c2', { score: 71, verdict: '观望', jobId: 'JD-1', source: 'single' }, 'u1')
  await store.recordScore('c1', { score: 82, verdict: '推荐面试', jobId: 'JD-1', source: 'batch' }, 'u1')

  const tools = plugin.serverTools({ userId: 'u1', sessionId: 's1' })
  check('批量工具已注册', typeof tools.batchScoreCandidates?.execute === 'function')
  const batch = tools.batchScoreCandidates.execute

  const first = await batch({ jobId: 'JD-1', limit: 20, force: false })
  check('只统计该岗位候选人', first.summary.total === 4, JSON.stringify(first.summary))
  check('默认跳过已评分的人', first.summary.skipped === 2 && first.summary.selected === 2, JSON.stringify(first.summary))
  check('失败隔离：一人失败不影响整批', first.summary.scored === 1 && first.summary.failed === 1)
  check('并发不超过 2', maxActive <= 2, `maxActive=${maxActive}`)
  check('榜单按分数降序', first.ranking.length === 1 && first.ranking[0].candidateId === 'c4' && first.ranking[0].score === 64)
  check('失败名单带原因', first.failures.length === 1 && first.failures[0].candidateId === 'c3' && first.failures[0].reason.includes('简历'))
  check('榜单文本含排名与失败说明', first.text.includes('排名') && first.text.includes('失败名单'))
  const c4 = await store.getCandidate('c4', 'u1')
  check('批量评分写入明细与来源', c4.lastDimensions?.length === 4 && c4.scoreHistory[0].source === 'batch')
  check('跳过名单可追溯', first.skipped.some(item => item.candidateId === 'c1' && item.lastScore === 82))

  console.log('\n【3】强制重评与模型异常：异常只记一条，不拖垮整批')
  throwFor = 'c6'
  fakeResumes.push({ key: 'c6', fileName: '周八.pdf', jobId: 'JD-1', chunkCount: 2 })
  await store.upsertCandidate({ candidateId: 'c6', fileName: '周八.pdf', jobId: 'JD-1', userId: 'u1' })
  const forced = await batch({ jobId: 'JD-1', limit: 30, force: true })
  check('force 不再跳过已评分', forced.summary.skipped === 0 && forced.summary.selected === 5, JSON.stringify(forced.summary))
  check('抛异常与材料缺失都记为失败', forced.summary.failed === 2 && forced.failures.some(f => f.candidateId === 'c6' && f.reason.includes('超时')))
  check('其余候选人仍完成评分', forced.summary.scored === 3 && forced.ranking.length === 3)
  check('重评留下新一条历史', (await store.getCandidate('c1', 'u1')).scoreHistory.length >= 3)
  throwFor = ''

  console.log('\n【4】空结果与跨用户隔离')
  const otherJob = await batch({ jobId: 'JD-不存在', limit: 10, force: false })
  check('无候选人时返回可读文案', otherJob.summary.total === 0 && otherJob.text.includes('没有可评估的候选人'))
  fakeResumes.length = 0 // 模拟 u2 名下没有简历
  const otherUserTools = require('./scenario-tools/recruitment').serverTools({ userId: 'u2', sessionId: 's2' })
  const otherUserResult = await otherUserTools.batchScoreCandidates.execute({ jobId: 'JD-1', limit: 10, force: true })
  check('另一用户看不到 u1 的候选人', otherUserResult.summary.total === 0)
  check('u1 的数据未被跨用户改写', (await store.getCandidate('c1', 'u1')).lastScore === 82)

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  if (failed) process.exitCode = 1
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
