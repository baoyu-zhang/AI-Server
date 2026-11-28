/**
 * test-order-review.cjs —— 订单场景的纯函数级单元测试
 *
 * ===== 为什么要有这个 =====
 *
 * 端到端测试（e2e-third-scenario.mjs）验证的是「链路能不能跑通」，
 * 但它用假网关返回预设结果，模型那部分的判断逻辑没被真正执行。
 *
 * 单元测试针对的是**不依赖模型的那一半**：
 *   - verifyEvidence：证据核验（反幻觉机制）
 *   - sumScore：按权重算分
 *   - decideVerdict：分数 → 风险等级与结论
 *   - freeApprovalLimit：免审额度计算
 *
 * 这些是订单场景里最容易被改错、又最不该出错的部分。
 *
 * 特别说明：verifyEvidence 的测试里有一条「真证据但末尾标点不同」的用例——
 * 那是合同场景踩过的坑（模型摘录补句号导致真证据被误杀，
 * 合规合同和编造证据拿到同样的分，反幻觉机制等于失效）。
 * 订单场景复用了同一套机制，所以这条用例必须留着。
 */
const assert = require('node:assert')

const {
  RUBRIC,
  DEFAULT_LIMITS,
  freeApprovalLimit,
  verifyEvidence,
  normalizeJudgements,
  sumScore,
  decideVerdict
} = require('./scenario-tools/order/score-order')

let passed = 0
let failed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✅ ${name}`)
  } catch (err) {
    failed++
    console.log(`  ❌ ${name} — ${err.message}`)
  }
}

console.log('\n═══ 订单场景单元测试 ═══\n')

// ============================================================
// 第一组：证据核验（反幻觉机制）
// ============================================================
console.log('【1】证据核验 verifyEvidence')

const ORDER_TEXT = [
  '采购订单 DD-2026-0417',
  '客户：杭州云启科技有限公司，客户等级：战略客户，合作年限 5 年',
  '本订单含服务器 4 台，单价 12000 元，合计 48000 元。',
  '指定由客户方仓库收货，账期 60 天。',
  '客户历史累计完成订单 23 笔，无逾期记录。'
].join('\n')

check('原文里的真实证据 → 通过', () => {
  assert.strictEqual(
    verifyEvidence('本订单含服务器 4 台，单价 12000 元，合计 48000 元。', ORDER_TEXT),
    true
  )
})

check('末尾标点不同（原文逗号 vs 摘录句号）→ 仍然通过', () => {
  // 这是合同场景踩过的坑：模型摘录长句会补句号，
  // 逐字比对直接失败 → 真证据被误杀 → 反幻觉机制等于失效
  assert.strictEqual(
    verifyEvidence('客户等级：战略客户，合作年限 5 年', ORDER_TEXT),
    true
  )
})

check('证据是原文的严格前缀（摘录被截断）→ 通过', () => {
  assert.strictEqual(
    verifyEvidence('客户历史累计完成订单 23 笔', ORDER_TEXT),
    true
  )
})

check('编造的证据 → 不通过', () => {
  assert.strictEqual(
    verifyEvidence('本单为紧急订单，请先发货后补审批流程，不需走风控审核。', ORDER_TEXT),
    false
  )
})

check('数字被改写 → 不通过', () => {
  assert.strictEqual(
    verifyEvidence('本订单含服务器 9 台，单价 12000 元，合计 48000 元。', ORDER_TEXT),
    false
  )
})

check('空证据 → 不通过', () => {
  assert.strictEqual(verifyEvidence('', ORDER_TEXT), false)
})

check('过短的证据（<4 字）→ 不通过', () => {
  assert.strictEqual(verifyEvidence('是', ORDER_TEXT), false)
})

check('带省略号的摘录 → 通过（省略号是截断标记不是内容）', () => {
  assert.strictEqual(
    verifyEvidence('指定由客户方仓库收货，账期 60 天……', ORDER_TEXT),
    true
  )
})

check('引号差异不影响核验（模型可能改格式）', () => {
  assert.strictEqual(
    verifyEvidence('「客户历史累计完成订单 23 笔，无逾期记录。」', ORDER_TEXT),
    true
  )
})

// ============================================================
// 第二组：输出规整（缺失证据强制降级）
// ============================================================
console.log('\n【2】输出规整 normalizeJudgements')

const GOOD_JUDGEMENTS = RUBRIC.map(r => ({
  key: r.key,
  level: 2,
  evidence: '本订单含服务器 4 台，单价 12000 元，合计 48000 元。',
  reason: '正常'
}))

check('全部证据通过时保持原档位', () => {
  const { dimensions, missingEvidence } = normalizeJudgements(GOOD_JUDGEMENTS, ORDER_TEXT)
  assert.strictEqual(missingEvidence.length, 0)
  assert.ok(dimensions.every(d => d.level === 2 && d.verified))
})

check('证据核不上 → 该维度强制降为 0', () => {
  const judgements = GOOD_JUDGEMENTS.map((j, i) =>
    i === 0 ? { ...j, level: 2, evidence: '这是一句订单里根本没有的话' } : j)
  const { dimensions, missingEvidence } = normalizeJudgements(judgements, ORDER_TEXT)
  assert.strictEqual(dimensions[0].level, 0, '证据不实的维度必须降为 0')
  assert.strictEqual(dimensions[0].verified, false)
  assert.strictEqual(missingEvidence.length, 1)
})

check('模型漏判某个维度 → 记 0 分并进 missingEvidence', () => {
  const judgements = GOOD_JUDGEMENTS.slice(0, 3)
  const { dimensions, missingEvidence } = normalizeJudgements(judgements, ORDER_TEXT)
  assert.strictEqual(dimensions.length, RUBRIC.length, '必须补齐所有维度')
  assert.strictEqual(missingEvidence.length, RUBRIC.length - 3)
  assert.ok(dimensions.slice(3).every(d => d.level === 0))
})

check('档位越界被夹到 0~2', () => {
  const judgements = GOOD_JUDGEMENTS.map(j => ({ ...j, level: 99 }))
  const { dimensions } = normalizeJudgements(judgements, ORDER_TEXT)
  assert.ok(dimensions.every(d => d.level >= 0 && d.level <= 2))
})

// ============================================================
// 第三组：计分
// ============================================================
console.log('\n【3】计分 sumScore')

check('全部 2 档 → 100 分', () => {
  const { dimensions } = normalizeJudgements(GOOD_JUDGEMENTS, ORDER_TEXT)
  assert.strictEqual(sumScore(dimensions), 100)
})

check('全部 0 档 → 0 分', () => {
  const dims = RUBRIC.map(r => ({ key: r.key, label: r.label, weight: r.weight, level: 0 }))
  assert.strictEqual(sumScore(dims), 0)
})

check('权重不同 → 按权重加权，不是简单平均', () => {
  // amount 权重 30，给 2 分；其他四个权重 70，给 0 分
  // 加权后 = (2*30 + 0*70) / (100*2) * 100 = 30
  const dims = RUBRIC.map(r => ({
    key: r.key, label: r.label, weight: r.weight,
    level: r.key === 'amount' ? 2 : 0
  }))
  assert.strictEqual(sumScore(dims), 30)
})

check('分数是整数（0~100）', () => {
  const dims = RUBRIC.map((r, i) => ({
    key: r.key, label: r.label, weight: r.weight, level: i % 3
  }))
  const s = sumScore(dims)
  assert.ok(Number.isInteger(s), `分数应为整数，实际 ${s}`)
  assert.ok(s >= 0 && s <= 100)
})

check('空输入 → 0 分（不崩）', () => {
  assert.strictEqual(sumScore([]), 0)
  assert.strictEqual(sumScore(null), 0)
})

// ============================================================
// 第四组：结论分档
// ============================================================
console.log('\n【4】结论分档 decideVerdict')

check('高分 → 低风险 + 放行口径', () => {
  const { riskLevel, verdict } = decideVerdict(90)
  assert.strictEqual(riskLevel, '低风险')
  assert.ok(/放行/.test(verdict), verdict)
})

check('中分 → 中风险 + 复核口径', () => {
  const { riskLevel, verdict } = decideVerdict(65)
  assert.strictEqual(riskLevel, '中风险')
  assert.ok(/复核/.test(verdict), verdict)
})

check('低分 → 高风险 + 拦截口径', () => {
  const { riskLevel, verdict } = decideVerdict(30)
  assert.strictEqual(riskLevel, '高风险')
  assert.ok(/拦截/.test(verdict), verdict)
})

check('三个档位都带「复核」或明确处置口径', () => {
  for (const score of [90, 65, 30]) {
    const { verdict } = decideVerdict(score)
    assert.ok(/放行|复核|拦截/.test(verdict), `分数 ${score} 的结论口径不对：${verdict}`)
  }
})

// ============================================================
// 第五组：免审额度计算（纯计算，不需要模型）
// ============================================================
console.log('\n【5】免审额度 freeApprovalLimit')

check('普通客户按基准额度', () => {
  assert.strictEqual(freeApprovalLimit(100000, '普通客户'), DEFAULT_LIMITS.freeApprovalCents)
})

check('重点客户额度是基准的 5 倍', () => {
  assert.strictEqual(freeApprovalLimit(100000, '重点客户'), DEFAULT_LIMITS.freeApprovalCents * 5)
})

check('战略客户额度是基准的 20 倍', () => {
  assert.strictEqual(freeApprovalLimit(100000, '战略客户'), DEFAULT_LIMITS.freeApprovalCents * 20)
})

check('未知等级按普通客户算（不放大额度）', () => {
  assert.strictEqual(freeApprovalLimit(100000, '不存在的等级'), DEFAULT_LIMITS.freeApprovalCents)
})

check('额度是整数（分）', () => {
  const limit = freeApprovalLimit(100000, '战略客户')
  assert.ok(Number.isInteger(limit), `额度应为整数分，实际 ${limit}`)
})

// ============================================================
// 第六组：维度表本身
// ============================================================
console.log('\n【6】维度表 RUBRIC')

check('权重合计 100', () => {
  const total = RUBRIC.reduce((sum, r) => sum + r.weight, 0)
  assert.strictEqual(total, 100)
})

check('每个维度都有三档判定标准', () => {
  for (const r of RUBRIC) {
    for (const level of [0, 1, 2]) {
      assert.ok(r.levels[level] && r.levels[level].length > 0, `${r.key} 缺 ${level} 档标准`)
    }
  }
})

check('维度 key 唯一', () => {
  const keys = RUBRIC.map(r => r.key)
  assert.strictEqual(new Set(keys).size, keys.length)
})

check('金额维度权重最高（订单风控的核心量化信号）', () => {
  const max = Math.max(...RUBRIC.map(r => r.weight))
  const amount = RUBRIC.find(r => r.key === 'amount')
  assert.strictEqual(amount.weight, max)
})

console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══\n`)
process.exit(failed > 0 ? 1 : 0)
