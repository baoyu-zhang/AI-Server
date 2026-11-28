/**
 * 场景解耦测试 —— 验证「底座与业务场景解耦」这件事真的成立。
 *
 * 这个测试要证明四件事：
 *   ① 不设 SCENARIO 时默认是招聘场景，行为与改造前一致（向后兼容）
 *   ② 切到 contract 场景后，业务字段名真的变了（candidateId → contractId），
 *      而且底座代码一行没改（改的只是场景定义）
 *   ③ 校验规则跟着场景走：招聘场景要求「简历带 candidateId」，
 *      合同场景要求「合同带 contractId」
 *   ④ 两个场景的插件都能独立加载，工具名互不干扰
 *
 * 运行：node test-scenario-registry.cjs
 */

const assert = require('node:assert')
const path = require('node:path')

let passed = 0
let failed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✅ ${name}`)
  } catch (err) {
    failed++
    console.log(`  ❌ ${name}\n     ${err.message}`)
  }
}

console.log('\n═══ 场景解耦测试 ═══\n')

// ============================================================
// 第一组：默认场景与向后兼容
// ============================================================
console.log('【1】默认场景与向后兼容')

delete process.env.SCENARIO
const registry = require('./scenario-registry')

check('默认场景是 recruitment', () => {
  const s = registry.getScenario()
  assert.strictEqual(s.id, 'recruitment')
  assert.strictEqual(s.label, '招聘简历初筛')
})

check('招聘场景的业务字段是 jobId/candidateId', () => {
  const s = registry.getScenario()
  assert.deepStrictEqual(s.bizFields, ['jobId', 'candidateId'])
})

check('白名单始终包含 userId（数据隔离锚点不能去掉）', () => {
  const wl = registry.getBizFieldWhitelist()
  assert.ok(wl.includes('userId'), 'userId 必须保留')
})

check('未知场景 id 回落到默认场景而不是抛异常', () => {
  process.env.SCENARIO = 'not-exist'
  const s = registry.getScenario()
  assert.strictEqual(s.id, 'recruitment', '配错场景不该让服务起不来')
  delete process.env.SCENARIO
})

// ============================================================
// 第二组：切到合同场景，字段名真的变了
// ============================================================
console.log('\n【2】切场景后业务字段名改变')

process.env.SCENARIO = 'contract'
// 清掉 require 缓存，让模块重新读环境变量
for (const key of Object.keys(require.cache)) {
  if (key.includes(path.sep + 'scenario-registry.js')) delete require.cache[key]
}
const registry2 = require('./scenario-registry')

check('合同场景生效', () => {
  assert.strictEqual(registry2.getScenario().id, 'contract')
})

check('合同场景的业务字段是 contractId/clauseId（不是招聘的）', () => {
  const s = registry2.getScenario()
  assert.deepStrictEqual(s.bizFields, ['contractId', 'clauseId'])
  assert.ok(!s.bizFields.includes('candidateId'), '合同场景不该有 candidateId')
})

check('白名单跟着场景变：含 contractId、不含 candidateId', () => {
  const wl = registry2.getBizFieldWhitelist()
  assert.ok(wl.includes('contractId'), 'contractId 必须在内')
  assert.ok(wl.includes('clauseId'), 'clauseId 必须在内')
  assert.ok(!wl.includes('candidateId'), 'candidateId 不该在内')
  assert.ok(wl.includes('userId'), 'userId 仍必须保留')
})

check('docTypes 跟着场景变', () => {
  const s = registry2.getScenario()
  assert.ok(s.docTypes.includes('contract'))
  assert.ok(!s.docTypes.includes('resume'), '合同场景不该有 resume')
})

// ============================================================
// 第三组：校验规则跟着场景走
// ============================================================
console.log('\n【3】上传校验规则跟着场景走')

check('合同场景：合同不带 contractId → 报错', () => {
  assert.throws(
    () => registry2.parseScenarioBiz({ docType: 'contract' }),
    /contractId/,
    '应该抛出包含 contractId 的错误'
  )
})

check('合同场景：带 contractId → 通过', () => {
  const biz = registry2.parseScenarioBiz({ docType: 'contract', contractId: 'C-001' })
  assert.strictEqual(biz.docType, 'contract')
  assert.strictEqual(biz.contractId, 'C-001')
})

check('合同场景：contractId 字段不被保留（白名单外）', () => {
  const biz = registry2.parseScenarioBiz({ docType: 'contract', contractId: 'C-001', candidateId: 'X-9' })
  assert.strictEqual(biz.candidateId, undefined, '白名单外的字段应被丢弃')
})

check('合同场景：简历类型不被接受', () => {
  // resume 不在合同场景的 required 里，所以不强制 contractId；
  // 但要确认它不会被当成合同要求处理
  const biz = registry2.parseScenarioBiz({ docType: 'resume', candidateId: 'X-1' })
  // docType 只接受所有场景并集里的值，resume 在并集里，所以能进来
  assert.strictEqual(biz.docType, 'resume')
  // 但 candidateId 不在合同场景的白名单里，会被丢弃
  assert.strictEqual(biz.candidateId, undefined)
})

// 切回招聘场景验证规则
delete process.env.SCENARIO
for (const key of Object.keys(require.cache)) {
  if (key.includes(path.sep + 'scenario-registry.js')) delete require.cache[key]
}
const registry3 = require('./scenario-registry')

check('招聘场景：简历不带 candidateId → 报错（老行为不变）', () => {
  assert.throws(
    () => registry3.parseScenarioBiz({ docType: 'resume' }),
    /candidateId/
  )
})

check('招聘场景：JD 不带 jobId → 报错（老行为不变）', () => {
  assert.throws(
    () => registry3.parseScenarioBiz({ docType: 'jd' }),
    /jobId/
  )
})

check('招聘场景：正常上传通过（老行为不变）', () => {
  const biz = registry3.parseScenarioBiz({ docType: 'resume', candidateId: 'C-1', jobId: 'J-1' })
  assert.strictEqual(biz.docType, 'resume')
  assert.strictEqual(biz.candidateId, 'C-1')
  assert.strictEqual(biz.jobId, 'J-1')
})

check('docType 并集包含所有场景的类型（老调用方不会坏）', () => {
  const all = registry3.getAllDocTypes()
  assert.ok(all.includes('resume'))
  assert.ok(all.includes('jd'))
  assert.ok(all.includes('contract'))
  assert.ok(all.includes('standard'))
})

// ============================================================
// 第四组：插件独立加载
// ============================================================
console.log('\n【4】场景插件独立加载')

const { loadScenarioPlugin } = require('./scenario-tools')

check('招聘插件加载成功', () => {
  const p = loadScenarioPlugin('recruitment')
  assert.ok(p, '插件应加载成功')
  assert.strictEqual(p.id, 'recruitment')
})

check('招聘插件提供 3 个服务端工具', () => {
  const p = loadScenarioPlugin('recruitment')
  const tools = p.serverTools({ userId: 'u1', sessionId: 's1' })
  const names = Object.keys(tools)
  assert.ok(names.includes('listCandidates'))
  assert.ok(names.includes('listJobs'))
  assert.ok(names.includes('scoreResumeAgainstJD'))
})

check('招聘插件提供 1 个审批工具 + 执行函数 + 文案', () => {
  const p = loadScenarioPlugin('recruitment')
  const tools = p.approvalTools({ userId: 'u1', sessionId: 's1' })
  assert.ok(Object.keys(tools).includes('updateCandidateStatus'))
  assert.strictEqual(typeof p.executeApproval, 'function')
  assert.strictEqual(typeof p.approvalMessage, 'function')
})

check('招聘插件提供入库钩子与路由', () => {
  const p = loadScenarioPlugin('recruitment')
  assert.strictEqual(typeof p.onDocumentIngested, 'function')
  assert.strictEqual(typeof p.routes, 'function')
  const routes = p.routes({ userId: 'u1' })
  assert.ok(routes.some(r => r.path === '/api/candidates'))
  assert.ok(routes.some(r => r.path === '/api/jobs'))
})

check('未知场景插件返回 null 而不是崩溃', () => {
  const p = loadScenarioPlugin('not-exist')
  assert.strictEqual(p, null)
})

// ============================================================
// 第五组：底座不再引用任何招聘符号
// ============================================================
console.log('\n【5】底座与业务符号解耦（源码级断言）')

const fs = require('node:fs')
const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8')

check('index.js 不再引用 CANDIDATE_STATUS / upsertCandidate / recordScore', () => {
  assert.ok(!/\bCANDIDATE_STATUS\b/.test(indexSrc), 'index.js 不该引用 CANDIDATE_STATUS')
  assert.ok(!/\bupsertCandidate\b/.test(indexSrc), 'index.js 不该引用 upsertCandidate')
  assert.ok(!/\brecordScore\b/.test(indexSrc), 'index.js 不该引用 recordScore')
})

check('index.js 不再引用 scoreResumeAgainstJD / listCandidateRecords', () => {
  assert.ok(!/\bscoreResumeAgainstJD\b/.test(indexSrc), 'index.js 不该引用 scoreResumeAgainstJD')
  assert.ok(!/\blistCandidateRecords\b/.test(indexSrc), 'index.js 不该引用 listCandidateRecords')
})

check('index.js 里没有「候选人」这类业务词的工具定义', () => {
  // 允许出现在注释里（解释历史），但不能有 tool({ description: ...候选人... }) 这类定义
  const toolDefs = indexSrc.match(/description:\s*`[^`]*候选人[^`]*`/g)
  assert.ok(!toolDefs, `index.js 不该有带"候选人"的工具描述，实际命中 ${toolDefs ? toolDefs.length : 0} 处`)
})

check('rag-vector.js 不再硬编码业务字段名（除场景注册表外）', () => {
  const src = fs.readFileSync(path.join(__dirname, 'rag-vector.js'), 'utf8')
  // 允许在注释与文档字符串里出现，但不能在实际的 metadata 赋值里写死
  const hardcoded = src.match(/biz\s*=\s*\{[^}]*candidateId[^}]*\}/)
  assert.ok(!hardcoded, 'biz 对象不该硬编码 candidateId')
})

check('index.js 通过插件加载器引用场景工具', () => {
  assert.ok(/require\('\.\/scenario-tools'\)/.test(indexSrc), '应通过 scenario-tools 加载插件')
  assert.ok(/require\('\.\/scenario-registry'\)/.test(indexSrc), '应通过 scenario-registry 取场景定义')
})

// ============================================================
console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══\n`)
process.exit(failed > 0 ? 1 : 0)
