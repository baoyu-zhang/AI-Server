/**
 * test-recruitment-compare.cjs —— 招聘横向对比接口回归
 *
 * 数据隔离：在任何业务 require 之前把 APP_DATA_DIR / CANDIDATES_STORE_FILE
 * 指到 /tmp 的测试专用目录，绝不碰正式候选人表。
 *
 * 为什么单独测这条接口：对比是「一次读多人的评分明细」，和单人评分、批量榜单
 * 的数据出口都不同。它最容易出的两类事故——把别人的候选人明细读出来（userId
 * 漏传），以及旧记录没明细时前端渲染出四个空格子——都只能靠接口层断言锁住。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-recruitment-compare'
process.env.CANDIDATES_STORE_FILE = process.env.CANDIDATES_STORE_FILE || '/tmp/test-recruitment-compare/candidates.json'

const fs = require('node:fs')
fs.rmSync('/tmp/test-recruitment-compare', { recursive: true, force: true })
fs.mkdirSync('/tmp/test-recruitment-compare', { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

/** 在 require 业务模块之前替换外部依赖，避免读真向量库、真模型 */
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

// 向量库只决定「谁有简历」，且必须按 userId 过滤——接口层的隔离正是靠它和 store 双路保证
const fakeResumes = {
  u1: [
    { key: 'c1', fileName: '张三.pdf', jobId: 'JD-1', chunkCount: 4 },
    { key: 'c2', fileName: '李四.pdf', jobId: 'JD-1', chunkCount: 3 },
    { key: 'c3', fileName: '王五.pdf', jobId: 'JD-1', chunkCount: 2 },
    { key: 'c4', fileName: '赵六.pdf', jobId: 'JD-1', chunkCount: 5 }
  ],
  u2: [{ key: 'd1', fileName: '别人的候选人.pdf', jobId: 'JD-2', chunkCount: 2 }]
}
mockModule('./rag-vector', {
  getCandidates: async userId => fakeResumes[userId] || [],
  getJobs: async () => [],
  searchVector: async () => []
})
mockModule('./score-resume', {
  scoreResumeAgainstJD: async () => { throw new Error('对比接口不该触发评分') },
  RUBRIC: {},
  verifyEvidence: () => true,
  inventedNumbers: () => []
})

/** 最小 res mock：handler 只用到 status() 和 json() */
function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this },
    json(payload) { this.body = payload; return this }
  }
}

async function main() {
  const store = require('./candidates-store')
  const plugin = require('./scenario-tools/recruitment')
  const routes = plugin.routes({})
  const compareRoute = routes.find(r => r.path === '/api/candidates/compare')
  const listRoute = routes.find(r => r.path === '/api/candidates')

  const dimensions = [
    { key: 'stack', label: '技术栈', weight: 25, level: 2, evidence: '熟悉 Node.js 与 Express，负责订单系统接口开发', reason: '技术栈完全匹配' },
    { key: 'experience', label: '项目经验', weight: 30, level: 1, evidence: '参与过订单系统', reason: '深度不足' },
    { key: 'complexity', label: '复杂度', weight: 25, level: 2, evidence: '处理过高并发场景', reason: '有实证' },
    { key: 'domain', label: '领域匹配', weight: 20, level: 1, evidence: '电商背景', reason: '相关但不完全一致' }
  ]
  // 门槛是带 note 的对象，对比视图要能逐项显示「满足/不满足 + 依据」
  const gate = {
    education: { satisfied: true, note: '本科，JD 要求本科及以上' },
    location: { satisfied: true, note: '深圳，与岗位一致' },
    availability: { satisfied: false, note: '一个月后到岗，JD 要求两周内' }
  }

  const NAMES = { c1: '张三', c2: '李四', c3: '王五', c4: '赵六', d1: '孙七' }
  for (const id of ['c1', 'c2', 'c3']) {
    await store.upsertCandidate({ candidateId: id, name: NAMES[id], fileName: `${NAMES[id]}.pdf`, jobId: 'JD-1', userId: 'u1' })
    await store.recordScore(id, {
      score: { c1: 82, c2: 71, c3: 64 }[id], verdict: '推荐面试', jobId: 'JD-1',
      dimensions, gate
    }, 'u1')
  }
  // c4 模拟历史记录：只有总分，没有四维明细。对比时要标 hasDetail=false 而不是渲染空格
  await store.upsertCandidate({ candidateId: 'c4', name: NAMES.c4, fileName: `${NAMES.c4}.pdf`, jobId: 'JD-1', userId: 'u1' })
  await store.recordScore('c4', { score: 60, verdict: '观望', jobId: 'JD-1' }, 'u1')
  await store.upsertCandidate({ candidateId: 'd1', name: NAMES.d1, fileName: `${NAMES.d1}.pdf`, jobId: 'JD-2', userId: 'u2' })
  await store.recordScore('d1', { score: 90, verdict: '推荐面试', jobId: 'JD-2', dimensions, gate }, 'u2')

  async function call(route, query, userId) {
    const res = mockRes()
    await route.handler({ query, user: { userId } }, res)
    return { status: res.statusCode, body: res.body }
  }

  console.log('\n【1】路由契约与参数校验')
  check('对比路由已挂载', !!compareRoute)
  let r = await call(compareRoute, {}, 'u1')
  check('缺 ids 返回 400', r.status === 400, JSON.stringify(r.body))
  r = await call(compareRoute, { ids: ',,,' }, 'u1')
  check('只有分隔符也返回 400', r.status === 400)
  r = await call(compareRoute, { ids: 'c1,c2,c3,c4,c5' }, 'u1')
  check('超过 4 人返回 400', r.status === 400)
  check('错误响应回传上限，前端可复用', r.body.limit === 4)

  console.log('\n【2】明细透传：四维分、证据、门槛一字不改')
  r = await call(compareRoute, { ids: 'c1,c2' }, 'u1')
  check('正常请求返回 200', r.status === 200)
  check('返回 2 人', r.body.data.length === 2, JSON.stringify(r.body.data.map(x => x.candidateId)))
  check('四维明细齐全', r.body.data[0].lastDimensions.length === 4)
  check('证据原文完整透传（不截断）', r.body.data[0].lastDimensions[0].evidence === dimensions[0].evidence)
  check('理由透传', r.body.data[0].lastDimensions[0].reason === dimensions[0].reason)
  check('维度分按 weight*level/2 算好', r.body.data[0].lastDimensions[0].points === 25)
  check('门槛逐项透传', r.body.data[0].lastGate.education.satisfied === true && r.body.data[0].lastGate.availability.satisfied === false)
  check('门槛依据透传', r.body.data[0].lastGate.availability.note === gate.availability.note)
  check('返回的是姓名而不是裸 id', r.body.data[0].name === '张三', r.body.data[0].name)
  check('响应回传对比上限', r.body.limit === 4)

  console.log('\n【3】旧记录与缺失 id')
  r = await call(compareRoute, { ids: 'c4' }, 'u1')
  check('无明细记录 hasDetail=false', r.body.data[0].hasDetail === false)
  check('无明细记录 dimensions 为空数组', Array.isArray(r.body.data[0].lastDimensions) && r.body.data[0].lastDimensions.length === 0)
  check('无明细记录仍有总分', r.body.data[0].lastScore === 60)
  r = await call(compareRoute, { ids: 'c1,nope' }, 'u1')
  check('不存在的 id 进 missing', r.body.data.length === 1 && r.body.missing.includes('nope'))
  check('缺失项不影响其他人', r.body.data[0].candidateId === 'c1')

  console.log('\n【4】userId 隔离：对比不能成为跨用户读取的口子')
  r = await call(compareRoute, { ids: 'c1,d1' }, 'u1')
  check('别人名下的 id 不出现在 data 里', r.body.data.every(x => x.candidateId !== 'd1'))
  check('别人名下的 id 进 missing（不泄露）', r.body.missing.includes('d1'))
  r = await call(compareRoute, { ids: 'c1' }, 'u2')
  check('u2 查 u1 的人得到空 data', r.body.data.length === 0)
  check('u2 侧显示为 missing', r.body.missing.includes('c1'))

  console.log('\n【5】列表接口的 hasDetail 标记（选择弹窗要提前提示）')
  r = await call(listRoute, { page: '1', pageSize: '10' }, 'u1')
  const withDetail = r.body.data.find(x => x.candidateId === 'c1')
  const withoutDetail = r.body.data.find(x => x.candidateId === 'c4')
  check('列表返回 hasDetail 字段', 'hasDetail' in withDetail)
  check('有明细的人标记为 true', withDetail.hasDetail === true)
  check('旧记录标记为 false', withoutDetail.hasDetail === false)
  check('分页形状未被对比功能破坏', !!r.body.page && Array.isArray(r.body.data))

  console.log('\n【6】分数区间筛选：闭区间、未评分不混入、逻辑矛盾报错')
  const idsOf = body => body.data.map(x => x.candidateId).sort()
  // 测试分数：c1=82 / c2=71 / c3=64 / c4=60（后两个来自历史记录与旧评分分支）
  r = await call(listRoute, { page: '1', minScore: '60', maxScore: '82' }, 'u1')
  check('闭区间含端点：60/82 都命中', JSON.stringify(idsOf(r.body)) === JSON.stringify(['c1', 'c2', 'c3', 'c4']), JSON.stringify(idsOf(r.body)))
  r = await call(listRoute, { page: '1', minScore: '75' }, 'u1')
  check('只有下界：筛掉 71/64/60', JSON.stringify(idsOf(r.body)) === JSON.stringify(['c1']), JSON.stringify(idsOf(r.body)))
  r = await call(listRoute, { page: '1', maxScore: '70' }, 'u1')
  check('只有上界：留下 64/60', JSON.stringify(idsOf(r.body)) === JSON.stringify(['c3', 'c4']), JSON.stringify(idsOf(r.body)))
  r = await call(listRoute, { page: '1', minScore: '71', maxScore: '82' }, 'u1')
  check('区间收窄：排除 64/60', JSON.stringify(idsOf(r.body)) === JSON.stringify(['c1', 'c2']))
  r = await call(listRoute, { page: '1', minScore: '90' }, 'u1')
  check('无命中时返回空页而非报错', r.status === 200 && r.body.data.length === 0 && r.body.page.total === 0)
  r = await call(listRoute, { page: '1', minScore: '' }, 'u1')
  check('空参数按不限处理（?minScore=）', r.body.data.length === 4, JSON.stringify(idsOf(r.body)))
  r = await call(listRoute, { page: '1', minScore: 'abc' }, 'u1')
  check('非数字参数按不限处理', r.body.data.length === 4)
  r = await call(listRoute, { page: '1', minScore: '80', maxScore: '70' }, 'u1')
  check('min>max 返回 400 而不是静默空列表', r.status === 400 && /最低分/.test(r.body.error))
  r = await call(listRoute, { page: '1', unscored: '1' }, 'u1')
  check('unscored 只留未评分的人', r.body.data.length === 0, 'u1 造的 4 人都有分数')
  r = await call(listRoute, { page: '1', unscored: '1' }, 'u2')
  check('u2 的人也已评分，unscored 为空', r.body.data.length === 0)
  r = await call(listRoute, { page: '1', status: '待筛选', maxScore: '75' }, 'u1')
  check('状态与分数可叠加', r.body.data.every(x => x.status === '待筛选' && x.lastScore <= 75))

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  if (failed) process.exitCode = 1
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
