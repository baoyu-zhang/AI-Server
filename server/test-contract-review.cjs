/**
 * test-contract-review.cjs —— 合同审查模块的单元测试
 *
 * ===== 为什么用纯函数级断言，而不是端到端 =====
 *
 * 端到端能验证"整条链路通不通"，但定位不了"证据校验为什么误杀真证据"。
 * 而且 Vectra 的 LocalIndex 是内存态的：服务进程写入的索引，测试进程读不到
 * （磁盘上有文件，但进程内的 index 实例不会自动重载）。
 * 跨进程共享索引要么在测试进程里重新加载，要么干脆在同进程内写入+读取——
 * 前者会把测试变成半个端到端，后者其实就是在测检索层。
 *
 * 所以这里把最容易出错的三块单独拎出来测：
 *   ① 反幻觉校验（verifyEvidence）：真证据必须通过，伪造证据必须被拦
 *   ② 分数计算（sumScore）：必须由代码按权重算，不能是模型给的
 *   ③ 结论口径（decideVerdict）：不能出现终局裁定用语
 *
 * ===== 踩过的坑（这里是最有价值的部分）=====
 *
 * 证据校验最初写成"归一化后 includes 完全相等"，结果真证据也被判失败：
 *   原文：  「甲方应在验收合格后 30 日内支付合同总价的 70% 款项，剩余 30% 于质保期满后支付。」
 *   模型摘：「甲方应在验收合格后 30 日内支付合同总价的 70% 款项。」
 * 中间内容一模一样，只有末尾标点不同（原文逗号 vs 摘录句号）。
 * 逐字比对直接失败 → 五个维度全记 0 分 → 反幻觉机制等于失效，
 * 因为"合规的合同"和"编造的证据"拿到同样的分。
 *
 * 修法：允许首尾标点差异，中间内容仍必须逐字一致。
 *
 * 运行：node test-contract-review.cjs
 */

const assert = require('node:assert')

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

console.log('\n═══ 合同审查模块测试 ═══\n')

const {
  RUBRIC,
  verifyEvidence,
  normalizeJudgements,
  sumScore,
  decideVerdict
} = require('./scenario-tools/contract/score-contract')

// ============================================================
// 第一组：证据核实（反幻觉机制的核心）
// ============================================================
console.log('【1】证据核实：真证据必须通过，伪造证据必须被拦')

const CONTRACT_TEXT = `第二条 付款条件
甲方应在验收合格后 30 日内支付合同总价的 70% 款项，剩余 30% 于质保期满后支付。乙方开具增值税专用发票。

第三条 违约责任
乙方承担一切直接或间接损失，且不设赔偿上限。甲方有权任意解除本合同且无需承担违约责任。`

check('真证据（逐字一致）通过核实', () => {
  const ok = verifyEvidence({
    evidence: '乙方承担一切直接或间接损失，且不设赔偿上限。'
  }, CONTRACT_TEXT)
  assert.strictEqual(ok, true)
})

check('真证据但末尾标点不同（模型补了句号）仍通过 —— 这是修过的那个坑', () => {
  const ok = verifyEvidence({
    evidence: '甲方应在验收合格后 30 日内支付合同总价的 70% 款项。'
  }, CONTRACT_TEXT)
  assert.strictEqual(ok, true, '末尾标点差异不该导致核实失败')
})

check('真证据但原文是逗号、摘录是分号也通过', () => {
  const text = '第一条 付款条件，甲方应在验收后付款。'
  const ok = verifyEvidence({ evidence: '甲方应在验收后付款。' }, text)
  assert.strictEqual(ok, true)
})

check('伪造证据（合同里没有这句话）被拦', () => {
  const ok = verifyEvidence({
    evidence: '乙方承担全部间接损失且赔偿上限为合同总价的三倍。'
  }, CONTRACT_TEXT)
  assert.strictEqual(ok, false)
})

check('把标准模板的话当成合同原文（跨文档混淆）被拦', () => {
  // 这正是最容易发生的幻觉：模型从标准模板摘了一句，却说它出自合同
  const ok = verifyEvidence({
    evidence: '甲方应在验收合格后 60 日内支付合同总价的 60% 款项。'
  }, CONTRACT_TEXT)
  assert.strictEqual(ok, false, '标准模板的条款不能当成合同原文')
})

check('只有中间一小段相同、内容被改写的证据被拦', () => {
  const ok = verifyEvidence({
    evidence: '甲方应在验收合格后 15 日内支付合同总价的 90% 款项。'
  }, CONTRACT_TEXT)
  assert.strictEqual(ok, false, '数字被改过就不该通过')
})

check('空证据被拦', () => {
  assert.strictEqual(verifyEvidence({ evidence: '' }, CONTRACT_TEXT), false)
})

check('过短的证据被拦（无核对价值）', () => {
  assert.strictEqual(verifyEvidence({ evidence: '是' }, CONTRACT_TEXT), false)
  assert.strictEqual(verifyEvidence({ evidence: '同意' }, CONTRACT_TEXT), false)
})

check('证据里多出标点也算通过（模型可能加省略号）', () => {
  const ok = verifyEvidence({
    evidence: '乙方承担一切直接或间接损失，且不设赔偿上限……'
  }, CONTRACT_TEXT)
  assert.strictEqual(ok, true)
})

// ============================================================
// 第二组：规整与降级
// ============================================================
console.log('\n【2】规整：证据对不上就强制降级')

check('证据核不上时 level>0 被强制降为 0', () => {
  const dims = [{ key: 'payment', level: 2, evidence: '合同里根本没有这句话。', reason: 'x' }]
  const { dimensions } = normalizeJudgements(dims, CONTRACT_TEXT)
  const payment = dimensions.find(d => d.key === 'payment')
  assert.strictEqual(payment.level, 0, `实际 ${payment.level}`)
  assert.strictEqual(payment.verified, false)
  assert.strictEqual(payment.evidence, '', '未核实的证据不该被展示')
})

check('模型漏判某个维度时按 0 记并标为缺失', () => {
  const { dimensions, missingEvidence } = normalizeJudgements([], CONTRACT_TEXT)
  assert.strictEqual(dimensions.length, 5, '五个维度都要有结果')
  assert.strictEqual(missingEvidence.length, 5)
  assert.ok(missingEvidence.every(m => m.reason.includes('模型未给出判定')))
})

check('降级原因写清楚了（法务看得懂为什么扣分）', () => {
  const dims = [{ key: 'liability', level: 2, evidence: '编的一句话', reason: 'x' }]
  const { missingEvidence } = normalizeJudgements(dims, CONTRACT_TEXT)
  const m = missingEvidence.find(x => x.key === 'liability')
  assert.ok(m && /证据无法在合同原文中核实/.test(m.reason), `实际 ${JSON.stringify(m)}`)
})

check('level 超出 0~2 会被夹紧', () => {
  const dims = [{ key: 'payment', level: 99, evidence: '乙方承担一切直接或间接损失，且不设赔偿上限。', reason: 'x' }]
  const { dimensions } = normalizeJudgements(dims, CONTRACT_TEXT)
  assert.strictEqual(dimensions.find(d => d.key === 'payment').level, 2)
})

// ============================================================
// 第三组：分数由代码算
// ============================================================
console.log('\n【3】分数：必须由代码按权重算')

check('权重合计为 100', () => {
  assert.strictEqual(RUBRIC.reduce((s, r) => s + r.weight, 0), 100)
})

check('五个维度 key 互不重复', () => {
  const keys = RUBRIC.map(r => r.key)
  assert.strictEqual(new Set(keys).size, keys.length)
  assert.strictEqual(keys.length, 5)
})

check('全部一致 = 100 分', () => {
  const dims = RUBRIC.map(r => ({ key: r.key, level: 2, weight: r.weight }))
  assert.strictEqual(sumScore(dims), 100)
})

check('全部明显偏离 = 0 分', () => {
  const dims = RUBRIC.map(r => ({ key: r.key, level: 0, weight: r.weight }))
  assert.strictEqual(sumScore(dims), 0)
})

check('分数是权重×档位÷2，不是模型给的连续分', () => {
  const dims = [
    { key: 'payment', level: 2 }, { key: 'liability', level: 0 },
    { key: 'term', level: 1 }, { key: 'ip', level: 0 }, { key: 'dispute', level: 2 }
  ]
  // (25*2 + 25*0 + 20*1 + 15*0 + 15*2) / 2 = (50+0+20+0+30)/2 = 50
  assert.strictEqual(sumScore(dims), 50)
})

check('同一份判定两次算出的分完全一致（可复现）', () => {
  const dims = RUBRIC.map(r => ({ key: r.key, level: 1, weight: r.weight }))
  assert.strictEqual(sumScore(dims), sumScore(dims))
})

// ============================================================
// 第四组：结论口径
// ============================================================
console.log('\n【4】结论口径：不能替法务做决定')

check('高分档的结论是「需复核后签署」而不是「可签」', () => {
  const v = decideVerdict(95).verdict
  assert.ok(/复核/.test(v), `实际 ${v}`)
  assert.ok(!/^可签|^可以签|^通过$/.test(v), `实际 ${v}`)
})

check('低分档的结论是「不建议直接签署」而不是「不可签」', () => {
  const v = decideVerdict(30).verdict
  assert.ok(/不建议直接签署/.test(v), `实际 ${v}`)
  assert.ok(!/^不可签/.test(v), `实际 ${v}`)
})

check('三个档位的结论都带「复核」字样', () => {
  for (const score of [95, 70, 30]) {
    assert.ok(/复核/.test(decideVerdict(score).verdict), `分数 ${score} 的结论缺复核口径`)
  }
})

check('风险等级分档正确', () => {
  assert.strictEqual(decideVerdict(95).level, 'low')
  assert.strictEqual(decideVerdict(70).level, 'medium')
  assert.strictEqual(decideVerdict(30).level, 'high')
})

// ============================================================
console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══\n`)
process.exit(failed > 0 ? 1 : 0)
