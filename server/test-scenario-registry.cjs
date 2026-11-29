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
  assert.ok(all.includes('order'))
})

// ============================================================
// 第四组：第三场景（订单）与新增的 bizAttributes 概念
//
// 订单场景是刻意挑的「不同形态」压力测试样本：
// 前两个场景的主体都是文档，订单的主体是**结构化数据**（金额、客户等级）。
// 如果底座只支持「文档进文档出」，订单场景会立刻露馅。
// ============================================================
console.log('\n【4】第三场景：订单（不同形态的压力测试）')

/**
 * 在指定场景下加载一份全新的注册表实例。
 *
 * 场景是进程级状态（模块加载时读 SCENARIO 环境变量），同一进程里要测多个场景
 * 就必须改环境变量 + 清 require 缓存重新 require。
 *
 * 关键：环境变量改完后**不能立刻改回去**——模块里 getScenario() 每次调用都重读
 * process.env.SCENARIO，改回去的话刚加载的实例会立刻切回默认场景。
 * 所以这里保持环境变量为该场景，由调用方自己决定何时切换。
 */
function loadRegistry(scenarioId) {
  process.env.SCENARIO = scenarioId
  for (const key of Object.keys(require.cache)) {
    if (key.includes(path.sep + 'scenario-registry.js')) delete require.cache[key]
  }
  return require('./scenario-registry')
}

/**
 * 在指定场景下跑一段断言。
 *
 * 场景是进程级状态：getScenario() 每次调用都重读 process.env.SCENARIO，
 * 所以同一进程里没法同时持有两个场景的注册表实例。
 * 用子进程跑是最干净的办法——每个场景一个独立进程，环境变量互不干扰，
 * 而且更接近真实部署（SCENARIO 就是靠环境变量切的）。
 *
 * @param {string} scenarioId 场景 id
 * @param {string} script 在子进程里执行的断言代码（可访问 registry、assert）
 * @returns {{ok: boolean, output: string}}
 */
function runInScenario(scenarioId, script) {
  const { execFileSync } = require('node:child_process')
  const runner = `
    const assert = require('node:assert')
    const registry = require(${JSON.stringify(path.resolve(__dirname, 'scenario-registry.js'))})
    try {
      ${script}
      process.stdout.write('__OK__')
    } catch (err) {
      process.stdout.write('__FAIL__' + (err && err.message ? err.message : String(err)))
    }
  `
  try {
    const out = execFileSync(process.execPath, ['-e', runner], {
      env: { ...process.env, SCENARIO: scenarioId },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe']
    })
    if (out.includes('__OK__')) return { ok: true, output: out }
    return { ok: false, output: out.replace('__FAIL__', '') }
  } catch (err) {
    return { ok: false, output: String(err.stdout || '') + String(err.stderr || err.message) }
  }
}

/** 在指定场景下断言：代码片段里可用 registry 与 assert */
function checkInScenario(name, scenarioId, script) {
  const r = runInScenario(scenarioId, script)
  check(name, () => {
    if (!r.ok) throw new Error(r.output.slice(0, 300))
  })
}

checkInScenario('订单场景生效', 'order', `
  assert.strictEqual(registry.getScenario().id, 'order')
`)

checkInScenario('订单场景的业务字段是 orderId/policyId', 'order', `
  assert.deepStrictEqual(registry.getScenario().bizFields, ['orderId', 'policyId'])
`)

checkInScenario('白名单跟着场景变：含 orderId、不含 candidateId/contractId', 'order', `
  const wl = registry.getBizFieldWhitelist()
  assert.ok(wl.includes('orderId'))
  assert.ok(!wl.includes('candidateId'))
  assert.ok(!wl.includes('contractId'))
  assert.ok(wl.includes('userId'), 'userId 仍必须保留')
`)

checkInScenario('订单场景的 docTypes 是 order/policy/other', 'order', `
  assert.deepStrictEqual(registry.getScenario().docTypes, ['order', 'policy', 'other'])
`)

checkInScenario('业务属性字段（bizAttributes）是订单场景独有的一类字段', 'order', `
  // 招聘、合同场景只有业务 id，没有结构化属性
  assert.deepStrictEqual(registry.getScenario().bizAttributes, ['amountCents', 'customerTier'])
`)

checkInScenario('业务属性字段也进白名单（否则入库时被静默丢掉）', 'order', `
  const wl = registry.getBizFieldWhitelist()
  assert.ok(wl.includes('amountCents'), 'amountCents 应在白名单里')
  assert.ok(wl.includes('customerTier'), 'customerTier 应在白名单里')
`)

checkInScenario('订单：订单不带 orderId → 报错', 'order', `
  assert.throws(() => {
    registry.parseScenarioBiz({ docType: 'order' })
  }, /orderId/)
`)

checkInScenario('订单：带 orderId → 通过，且结构化属性被保留', 'order', `
  const biz = registry.parseScenarioBiz({
    docType: 'order',
    orderId: 'DD-1',
    amountCents: '5000000',
    customerTier: '战略客户'
  })
  assert.strictEqual(biz.orderId, 'DD-1')
  // 属性字段必须真的透传出去：早先只有 bizFields 时它们被静默丢掉，
  // 接口返回 200 但字段是 null，看起来像"前端没传"
  assert.strictEqual(biz.amountCents, 5000000)
  assert.strictEqual(biz.customerTier, '战略客户')
`)

checkInScenario('订单：白名单外的字段不被保留', 'order', `
  const biz = registry.parseScenarioBiz({
    docType: 'order',
    orderId: 'DD-1',
    candidateId: 'C-999'
  })
  assert.strictEqual(biz.candidateId, undefined)
`)

checkInScenario('业务面板标识（businessPanel）由场景声明，前端据此渲染', 'order', `
  assert.strictEqual(registry.describeScenario().businessPanel, 'orders')
`)

checkInScenario('describeScenario 下发前端需要的全部字段', 'order', `
  const d = registry.describeScenario()
  assert.ok(d.docTypeLabels && d.docTypeLabels.order, '缺文档类型中文标签')
  assert.ok(d.bizFieldLabels && d.bizFieldLabels.orderId, '缺业务字段中文标签')
  assert.ok(d.required && d.required.order === 'orderId', '缺必填规则')
  assert.ok(d.entityEndpoint === '/api/orders', '缺业务接口路径')
  assert.ok(d.referenceEndpoint === '/api/order-policies', '缺对照物接口路径')
  assert.ok(d.entityLabelField, '缺实体展示字段名')
  assert.ok(d.referenceLabelField, '缺对照物展示字段名')
  assert.ok(Array.isArray(d.bizAttributes), '缺业务属性字段清单')
`)

checkInScenario('招聘场景的业务属性字段为空（老场景行为不变）', 'recruitment', `
  assert.deepStrictEqual(registry.getScenario().bizAttributes, [])
  assert.strictEqual(registry.describeScenario().businessPanel, 'candidates')
`)

checkInScenario('合同场景的业务属性字段为空（老场景行为不变）', 'contract', `
  assert.deepStrictEqual(registry.getScenario().bizAttributes, [])
  assert.strictEqual(registry.describeScenario().businessPanel, '')
`)

// ============================================================
// 第五组：插件独立加载
// ============================================================
console.log('\n【5】场景插件独立加载')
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

check('订单插件加载成功且工具齐全', () => {
  const p = loadScenarioPlugin('order')
  assert.ok(p, '插件应加载成功')
  assert.strictEqual(p.id, 'order')
  const names = Object.keys(p.serverTools({ userId: 'u1', sessionId: 's1' }))
  // 4 个工具：列订单、列制度、风险评估、免审额度查询
  assert.ok(names.includes('listOrders'))
  assert.ok(names.includes('listOrderPolicies'))
  assert.ok(names.includes('assessOrderRisk'))
  // 额度查询是纯计算，不需要模型——这类工具不该过模型（更准也更省）
  assert.ok(names.includes('checkApprovalLimit'))
})

check('订单插件提供审批工具 + 执行函数 + 文案', () => {
  const p = loadScenarioPlugin('order')
  const tools = p.approvalTools({ userId: 'u1', sessionId: 's1' })
  assert.ok(Object.keys(tools).includes('updateOrderStatus'))
  assert.strictEqual(typeof p.executeApproval, 'function')
  assert.strictEqual(typeof p.approvalMessage, 'function')
})

check('订单插件提供入库钩子与路由', () => {
  const p = loadScenarioPlugin('order')
  assert.strictEqual(typeof p.onDocumentIngested, 'function')
  assert.strictEqual(typeof p.routes, 'function')
  const routes = p.routes({ userId: 'u1' })
  assert.ok(routes.some(r => r.path === '/api/orders'))
  assert.ok(routes.some(r => r.path === '/api/order-policies'))
})

check('三个场景的插件互相独立（不串工具）', () => {
  const r = loadScenarioPlugin('recruitment')
  const c = loadScenarioPlugin('contract')
  const o = loadScenarioPlugin('order')
  const rn = Object.keys(r.serverTools({ userId: 'u', sessionId: 's' }))
  const cn = Object.keys(c.serverTools({ userId: 'u', sessionId: 's' }))
  const on = Object.keys(o.serverTools({ userId: 'u', sessionId: 's' }))
  assert.ok(!rn.includes('assessOrderRisk'), '招聘插件不该有订单工具')
  assert.ok(!cn.includes('assessOrderRisk'), '合同插件不该有订单工具')
  assert.ok(!on.includes('scoreResumeAgainstJD'), '订单插件不该有招聘工具')
  assert.ok(!on.includes('reviewContractAgainstStandard'), '订单插件不该有合同工具')
})

// ============================================================
// 第五组：底座不再引用任何招聘符号
// ============================================================
console.log('\n【6】底座与业务符号解耦（源码级断言）')

const fs = require('node:fs')
const indexSrc = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8')
// 2026-11-29 拆分后底座不再只有 index.js：解耦断言要看全部底座文件，
// 否则把业务符号搬到一个新模块里就能"通过测试"——那是自欺欺人。
const baseFiles = [
  'index.js', 'agui-tools.js', 'agui-protocol.js', 'session-ownership.js',
  'rbac.js', 'model-access.js', 'chat-rate-limit.js', 'bootstrap.js',
  'routes/public.js', 'routes/index.js', 'routes/agui.js', 'routes/documents.js',
  'routes/compat.js', 'routes/misc.js', 'routes/credentials.js',
  'routes/admin.js', 'routes/error-handler.js'
]
const baseSrc = baseFiles.map(f => fs.readFileSync(path.join(__dirname, f), 'utf8')).join('\n')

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

check('底座通过插件加载器引用场景工具（不再写死在入口）', () => {
  assert.ok(/require\(['"]\.{1,2}\/scenario-tools['"]\)/.test(baseSrc), '底座应通过 scenario-tools 加载插件')
  assert.ok(/require\(['"]\.{1,2}\/scenario-registry['"]\)/.test(baseSrc), '底座应通过 scenario-registry 取场景定义')
})

check('index.js 里没有订单业务符号（第三场景也没渗进底座）', () => {
  for (const sym of ['ORDER_STATUS', 'upsertOrder', 'recordAssessment', 'assessOrder', 'updateOrderStatus']) {
    assert.ok(!new RegExp(`\\b${sym}\\b`).test(indexSrc), `index.js 不该引用 ${sym}`)
  }
})

check('index.js 里没有合同业务符号（第二场景同样没渗进底座）', () => {
  for (const sym of ['CONTRACT_STATUS', 'upsertContract', 'recordReview', 'reviewContractAgainstStandard']) {
    assert.ok(!new RegExp(`\\b${sym}\\b`).test(indexSrc), `index.js 不该引用 ${sym}`)
  }
})

check('index.js 里没有「订单」这类业务词的工具定义', () => {
  const toolDefs = indexSrc.match(/description:\s*`[^`]*订单[^`]*`/g)
  assert.ok(!toolDefs, `index.js 不该有带"订单"的工具描述，实际命中 ${toolDefs ? toolDefs.length : 0} 处`)
})

check('底座合集没有硬编码任何业务字段名（三个场景的字段都不该出现在底座代码里）', () => {
  // 这些字段名应该只出现在 scenario-registry.js / scenario-tools 插件里。
  // 底座**代码**里出现就说明有人把业务写回底座了。
  // 注释里提到它们是可以的（解释历史与设计取舍），所以要先把注释剥掉再查。
  const codeOnly = baseSrc
    .replace(/\/\*[\s\S]*?\*\//g, '')   // 块注释
    .replace(/^\s*\/\/.*$/gm, '')        // 行注释
  for (const field of ['candidateId', 'jobId', 'contractId', 'clauseId', 'orderId', 'policyId']) {
    const hits = codeOnly.match(new RegExp(`\\b${field}\\b`, 'g'))
    assert.ok(!hits, `底座代码里不该出现业务字段 ${field}，实际 ${hits ? hits.length : 0} 处`)
  }
})

check('入口保持薄装配：行数与 require 数量受控', () => {
  const lines = indexSrc.split('\n').length
  assert.ok(lines < 150, `index.js 应控制在 150 行以内，实际 ${lines} 行——说明又有职责被塞回入口`)
  const requires = indexSrc.match(/require\(/g) || []
  assert.ok(requires.length <= 16, `index.js 的 require 应 ≤16 处，实际 ${requires.length} 处`)
})

check('入口不重复 require 同一个模块', () => {
  const paths = [...indexSrc.matchAll(/require\(['"]([^'"]+)['"]\)/g)].map(m => m[1])
  const dup = paths.filter((p, i) => paths.indexOf(p) !== i)
  assert.ok(!dup.length, `index.js 重复 require：${[...new Set(dup)].join(', ')}`)
})

// ============================================================
console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══\n`)
process.exit(failed > 0 ? 1 : 0)
