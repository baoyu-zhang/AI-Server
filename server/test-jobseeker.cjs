/**
 * test-jobseeker.cjs —— 求职场景的闸门、隔离与插件契约回归
 *
 * 数据隔离：在任何业务 require 之前把 APP_DATA_DIR 和 JOBSEEKER_STORE_FILE
 * 指到 /tmp，绝不碰正式简历、诊断和练习记录。
 *
 * 为什么要专门测闸门：模型编证据在这个场景里不是"分数偏低"，而是"教人编履历"。
 * verifyEvidence 之前踩过"补个句号误杀真证据、编造也拿 0 分"的坑——
 * 那种情况下合规和造假说不清，机制等于失效。所以两组断言都要有。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-jobseeker'
process.env.JOBSEEKER_STORE_FILE = process.env.JOBSEEKER_STORE_FILE || '/tmp/test-jobseeker/jobseeker.json'

const fs = require('node:fs')

// 每次从空库开始：否则上一次运行留下的草稿会让"只有 1 条"这类断言失败。
// 目录固定为 /tmp，只删这一处测试专用目录，不碰任何项目数据。
fs.rmSync('/tmp/test-jobseeker', { recursive: true, force: true })
fs.mkdirSync('/tmp/test-jobseeker', { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

async function main() {
  const store = require('./scenario-tools/jobseeker/jobseeker-store')
  const coach = require('./scenario-tools/jobseeker/resume-coach')
  const registry = require('./scenario-registry')
  const { loadScenarioPlugin } = require('./scenario-tools')

  console.log('\n【1】反幻觉闸门：真证据不误杀、编造拦得住')
  const source = '我负责订单系统的开发,用 Node.js 写了接口'
  check('逐字证据通过', coach.verifyEvidence('我负责订单系统的开发', source))
  check('首尾标点不同仍通过（历史坑）', coach.verifyEvidence('我负责订单系统的开发。', source))
  check('两处原文拼成的引用通过', coach.verifyEvidence('我负责订单系统的开发，用 Node.js 写了接口。', source))
  check('编造的证据被拦下', !coach.verifyEvidence('我主导过亿级系统重构', source))
  check('空证据不通过', !coach.verifyEvidence('', source))

  console.log('\n【2】数字闸门：新数字必拦、原文数字放行')
  const base = '把接口耗时从 800ms 降到 200ms'
  check('原文已有的数字放行', coach.inventedNumbers('接口耗时 800ms 优化到 200ms', base).length === 0)
  const invented = coach.inventedNumbers('接口耗时降低 40%，带 5 人团队', base)
  check('编造的 40% 被抓出', invented.includes('40'))
  check('编造的 5 人被抓出', invented.includes('5'))
  check('无数字文本不误报', coach.inventedNumbers('负责接口开发', base).length === 0)

  console.log('\n【3】业务存储：userId 隔离与按条件筛选')
  store.resetCacheForTest()
  const a = await store.addDraft({ candidateId: 'me', jobId: 'fe', items: [{ original: 'a', rewritten: 'b' }], needsConfirm: [] }, 'user-A')
  await store.addDraft({ candidateId: 'other', jobId: 'fe', items: [], needsConfirm: [] }, 'user-B')
  const aList = await store.listDrafts('user-A')
  const bList = await store.listDrafts('user-B')
  check('A 只能看到自己的草稿', aList.length === 1 && aList[0].candidateId === 'me')
  check('B 只能看到自己的草稿', bList.length === 1 && bList[0].candidateId === 'other')
  check('越权按 id 读取返回 null', (await store.getDraft(a.id, 'user-B')) === null)
  check('本人按 id 读取成功', (await store.getDraft(a.id, 'user-A')) !== null)
  check('按 candidateId 过滤生效', (await store.listDrafts('user-A', { candidateId: 'me' })).length === 1)
  check('不传 userId 时不过滤（评测脚本口径）', (await store.listDrafts('')).length === 2)
  const saved = JSON.parse(fs.readFileSync(store.STORE_FILE, 'utf8'))
  check('落盘文件是可解析 JSON 且含两张草稿', Array.isArray(saved.drafts) && saved.drafts.length === 2)

  console.log('\n【3b】删除与一键清空：只动当前用户可见的记录')
  const extraA = await store.addDraft({ candidateId: 'tmp-a', jobId: 'fe', items: [], needsConfirm: [] }, 'user-A')
  const extraB = await store.addDraft({ candidateId: 'tmp-b', jobId: 'fe', items: [], needsConfirm: [] }, 'user-B')
  check('越权单条删除返回 false', (await store.remove('drafts', extraB.id, 'user-A')) === false)
  check('本人单条删除成功', (await store.remove('drafts', extraA.id, 'user-A')) === true)
  check('单条删除后本人只剩原草稿', (await store.listDrafts('user-A')).length === 1)
  check('越权删除没动对方数据', (await store.listDrafts('user-B')).length === 2)
  check('按类型清空只删本人（1 条）', (await store.clear('drafts', 'user-A')) === 1)
  check('按类型清空后本人已空', (await store.listDrafts('user-A')).length === 0)
  check('按类型清空不碰对方', (await store.listDrafts('user-B')).length === 2)
  const diagA = await store.addDiagnosis({ candidateId: 'tmp-a', items: [] }, 'user-A')
  const diagB = await store.addDiagnosis({ candidateId: 'tmp-b', items: [] }, 'user-B')
  check('一键清空只删本人（1 条）', (await store.clearAll('user-A')) === 1)
  check('一键清空不碰对方诊断', (await store.getDiagnosis(diagB.id, 'user-B')) !== null)
  check('自己的诊断确实已删', (await store.getDiagnosis(diagA.id, 'user-A')) === null)
  let invalidKindRejected = false
  try { await store.clear('not-a-kind', 'user-A') } catch { invalidKindRejected = true }
  check('未知记录类型不 silently 清空', invalidKindRejected)

  console.log('\n【4】场景注册与插件契约')
  const s = registry.SCENARIOS.jobseeker
  check('场景已注册', Boolean(s) && s.id === 'jobseeker')
  // describeScenario 返回的是当前 SCENARIO（默认招聘），所以这里断言注册定义本身
  check('业务面板标识为 jobseeker', s.businessPanel === 'jobseeker')
  check('备份清单包含 jobseeker.json', registry.getPersistenceFiles().includes('jobseeker.json'))
  check('场景必填项声明正确', s.required.resume === 'candidateId' && s.required.jd === 'jobId')
  check('上传白名单放行两个业务字段', ['candidateId', 'jobId'].every(f => registry.getBizFieldWhitelist().includes(f)))

  process.env.SCENARIO = 'jobseeker'
  const plugin = loadScenarioPlugin()
  check('加载器能找到 jobseeker 插件', plugin?.id === 'jobseeker')
  const tools = plugin.serverTools({ userId: 'user-A', sessionId: 's1' })
  const names = Object.keys(tools)
  check('六个业务工具齐全', ['listMyResumes', 'listTargetJobs', 'diagnoseResume', 'rewriteResumeForJD', 'generateInterviewQuestions', 'evaluateAnswer'].every(n => names.includes(n)), names.join(','))
  check('无审批工具（写操作不覆盖原简历）', Object.keys(plugin.approvalTools()).length === 0)
  const routes = plugin.routes({})
  check('六条路由且路径正确', JSON.stringify(routes.map(r => r.path)) === JSON.stringify([
    '/api/resumes', '/api/jobs', '/api/jobseeker/overview',
    '/api/jobseeker/records/:kind/:id', '/api/jobseeker/records/:kind', '/api/jobseeker/records'
  ]))
  check('三条删除路由声明 DELETE', routes.filter(r => r.method === 'delete').length === 3)
  const { registerScenarioRoutes } = require('./agui-tools')
  const registered = []
  registerScenarioRoutes({
    get: (p) => registered.push(['GET', p]),
    delete: (p) => registered.push(['DELETE', p])
  })
  check('底座按声明注册 DELETE 路由', registered.some(([m, p]) => m === 'DELETE' && p === '/api/jobseeker/records'))
  check('旧路由仍按 GET 注册', registered.filter(([m]) => m === 'GET').length === 3)
  delete process.env.SCENARIO

  console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
  if (failed) process.exitCode = 1
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
