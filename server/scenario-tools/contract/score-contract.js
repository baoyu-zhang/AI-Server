/**
 * score-contract.js —— 合同条款审查（合同场景的领域工具核心）
 *
 * 职责：检索「待审合同」与「公司标准模板」→ 让模型逐项判定风险 → 代码加总 →
 *       返回可解释的结构化结果。
 *
 * ===== 这是「架构可复制」的验证件，不是另一个招聘系统 =====
 *
 * 写这个文件的目的，是证明三件事：
 *   ① 业务字段可以换：这里用 contractId / clauseId，不是 candidateId / jobId
 *   ② 业务维度可以换：招聘是「技能/经验/复杂度/领域」，合同是「付款/违约/期限/知识产权/争议解决」
 *   ③ 底座不用改：检索、权限过滤、证据反幻觉、分数由代码算——全部复用底座能力
 *
 * 如果做这个场景需要改 rag-vector.js 或 index.js，说明解耦没做到位。
 * 实测：底座零改动，只新增 scenario-tools/contract.js 和本文件。
 *
 * ===== 为什么分数仍然必须由代码算 =====
 * 与 score-resume.js 同一个理由：
 *   1. 可复现：同一份合同问两次，模型的连续分能差 15 分；离散档位（0/1/2）方差小得多
 *   2. 可解释：每一项的分是「权重 × 档位」，法务问「为什么这条扣分」能答出具体维度
 *   3. 可评测：结构化 level 能写断言，一个数字不能
 *
 * ===== 反幻觉机制与招聘场景一致 =====
 * 模型要给 level>0，就必须摘一句合同原文作证据。摘不出来，代码强制降为 0
 * 并记入 missingEvidence。这条校验在代码里，不依赖 prompt 是否被遵守。
 *
 * ===== 合规红线：只提示风险，绝不代签 =====
 * 与招聘场景「绝不自动淘汰」同理，且更严格：
 *   1) 结论用词不用「通过 / 可签 / 不可签」，改为「需法务复核」
 *   2) 每一项必须附合同原文证据，保证结论可解释、可申诉
 *   3) 系统内不存在「自动批准 / 自动放行」的代码路径
 *   4) 明确声明模型只做「与标准模板的差异比对」，不做法律意见
 *
 * 本模块不出现 express / AG-UI / SSE 任何协议代码，可被脚本直接调用做评测。
 */
const path = require('path')
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') })
const { generateText, Output } = require('ai')
const modelProvider = require('../../model-provider') // 模型接入点唯一出口：内网网关在这里生效
const { z } = require('zod')
const { searchVector } = require('../../rag-vector')

/**
 * 结构化判定用 chat 模型，不用 deepseek-reasoner。
 * 原因与 score-resume.js 相同：结构化输出需要模型稳定返回 JSON，
 * reasoner 对工具调用 / JSON mode 的支持有限，容易拿不到结构。
 */
const MODEL_JUDGE = process.env.MODEL_JUDGE || 'deepseek-chat'

// 每份材料取几条片段。4 条 × 800 字 ≈ 3200 字，两份约 5k token 输入。
const CHUNKS_PER_SIDE = 4

/**
 * 审查维度与权重（合计 100）。
 *
 * 为什么是这五项：合同审查实务里最常出问题、也是最值得机器先筛一遍的地方。
 * 权重不同是有意的——付款与违约的后果比"争议解决条款"更直接，所以给更高权重。
 */
const RUBRIC = [
  {
    key: 'payment',
    label: '付款条件',
    weight: 25,
    // 判定依据：公司标准怎么写才是合规
    basis: '付款节点、付款比例、预付款担保、发票与付款的先后顺序',
    levels: {
      2: '与公司标准一致：付款节点、比例、担保都符合标准模板',
      1: '存在偏离但风险可控：如付款比例不同但有担保、节点略提前',
      0: '明显偏离：公司预付比例过高、无担保、付款先于验收、缺少发票约定'
    }
  },
  {
    key: 'liability',
    label: '违约责任',
    weight: 25,
    basis: '违约责任是否对等、赔偿上限、间接损失排除、解除权',
    levels: {
      2: '与公司标准一致：责任对等、有赔偿上限、排除间接损失',
      1: '存在偏离但风险可控：如赔偿上限偏低、缺少某一条标准约定',
      0: '明显偏离：责任完全不对等、无赔偿上限、承担全部间接损失、对方任意解除'
    }
  },
  {
    key: 'term',
    label: '合同期限',
    weight: 20,
    basis: '期限长度、续约条件、自动续约、终止条件',
    levels: {
      2: '与公司标准一致：期限、续约与终止条件都符合标准模板',
      1: '存在偏离但风险可控：如期限略长、续约需提前通知',
      0: '明显偏离：期限过长、对方可无条件解除、自动续约且无法拒绝'
    }
  },
  {
    key: 'ip',
    label: '知识产权',
    weight: 15,
    basis: '成果归属、授权范围、第三方材料侵权担保',
    levels: {
      2: '与公司标准一致：成果归属清晰、授权范围合理、有侵权担保',
      1: '存在偏离但风险可控：如授权范围偏宽但有对价',
      0: '明显偏离：成果全部归对方、无侵权担保、可无偿转授权'
    }
  },
  {
    key: 'dispute',
    label: '争议解决',
    weight: 15,
    basis: '管辖法院或仲裁机构、适用法律、语言',
    levels: {
      2: '与公司标准一致：管辖与适用法律符合标准模板',
      1: '存在偏离但风险可控：如管辖地由双方协商确定',
      0: '明显偏离：管辖地在对方所在地、约定外国仲裁、语言不利于我方'
    }
  }
]

/**
 * 模型输出的结构（严格 schema，模型返回的一定是符合 schema 的对象）。
 */
const judgeSchema = z.object({
  dimensions: z.array(
    z.object({
      key: z.enum(RUBRIC.map(r => r.key)).describe('维度标识，必须用给定的英文 key'),
      // 只判档位，不让模型直接给分：分数由代码按权重算，保证可复现
      level: z.number().int().min(0).max(2).describe('风险档位：0=明显偏离，1=可控偏离，2=一致'),
      // 反幻觉的唯一机制：摘不出原文证据，这一项会被代码强制降为 0
      evidence: z.string().describe('合同中的原文片段，必须逐字引用；找不到依据就留空字符串'),
      reason: z.string().describe('一句话说明为什么判这个档位')
    })
  ).describe('每个维度的判定结果，五个维度都要有')
})

/**
 * 构建提示词。
 *
 * 两个刻意的设计：
 *   ① 只让模型判「与标准模板的差异」，不给它法律意见空间——它的职责是比对，不是当律师
 *   ② 明确要求逐字引用原文——这是反幻觉的第一道闸（第二道在代码里）
 */
function buildPrompt({ contractId, standardId, contractText, standardText }) {
  const dims = RUBRIC.map(d =>
    `- ${d.key}（${d.label}，权重 ${d.weight}%）\n  判定依据：${d.basis}\n` +
    `  2=一致：${d.levels[2]}\n  1=可控偏离：${d.levels[1]}\n  0=明显偏离：${d.levels[0]}`
  ).join('\n')

  return `你是合同条款审查助手。任务是把一份待审合同与公司标准模板逐项比对，找出偏离标准的条款。

合同编号：${contractId}
标准模板编号：${standardId}

【待审合同片段】
${contractText}

【公司标准模板片段】
${standardText}

【审查维度】
${dims}

【输出要求】
1. 五个维度都要给出判定，不确定就给 level=1 并在 reason 里说明依据不足。
2. evidence 必须是【待审合同】里的原文，逐字摘录，指明是哪一条。
   在待审合同里找不到对应条款 → evidence 留空字符串，不要从标准模板里抄。
3. reason 用一句话说明为什么判这个档位。
4. 只做「与标准模板的差异比对」，不要给法律意见、不要判断合同是否合法有效。`
}

/**
 * 校验证据真实性：模型摘的 evidence 必须真的出现在待审合同文本里。
 *
 * 为什么必须做这层校验：模型有时会「顺手编一句看起来很像的话」，
 * 或者把标准模板的条款误当成合同原文摘出来。这两种情况都会让结论看起来有据可依，
 * 实际是幻觉——在合同审查里这是致命的（法务会拿它当依据）。
 *
 * ===== 校验严格到什么程度（踩过的坑）=====
 *
 * 最初用的是"归一化后 includes 完全相等"，结果真实原文证据也被判为核实失败。
 * 原因：模型摘录时会把截断的句子补上句号——原文是
 *   「甲方应在验收合格后 30 日内支付合同总价的 70% 款项，剩余 30% 于质保期满后支付。」
 * 模型摘成
 *   「甲方应在验收合格后 30 日内支付合同总价的 70% 款项。」
 * 中间内容一模一样，只有末尾标点不同（原文逗号 vs 摘录句号），逐字比对直接失败。
 *
 * 结果是：反幻觉机制把真证据也毙掉了，五个维度全记 0 分——比不做校验还糟，
 * 因为它让"合规的合同"和"编造的证据"得到同样的分，校验等于失效。
 *
 * 现在改成：**允许首尾标点差异，中间内容必须逐字一致**。
 * 具体做法是拿"去掉首尾标点后的证据"去比对"去掉首尾标点后的原文片段"，
 * 并额外允许原文在证据结束处紧跟任意标点或文字（即证据是原文的一个真子串）。
 *
 * @param {object} item 单条判定
 * @param {string} contractText 待审合同全文
 * @returns {boolean} 证据是否可验证
 */
function verifyEvidence(item, contractText) {
  const evidence = String(item?.evidence || '').trim()
  if (!evidence) return false

  // 归一化：去掉所有空白与成对引号（模型摘录时可能改格式）
  const normalize = (s) => s.replace(/\s+/g, '').replace(/[「」“”"'’]/g, '')
  // 去掉首尾标点：句末句号/逗号/分号的差异不算内容差异。
  // 省略号（…… / …）也在内——模型摘录长条款时经常用省略号收尾，
  // 那不是内容，是它的截断标记，不该因此判证据不实。
  const stripEdgePunct = (s) => s
    .replace(/^[，。；：、！？,.;:!?…]+/, '')
    .replace(/[，。；：、！？,.;:!?…]+$/, '')

  const evidenceKey = stripEdgePunct(normalize(evidence))
  if (evidenceKey.length < 4) return false // 太短的片段（"是" "同意"）没有核对价值

  const contractKey = normalize(contractText)
  if (contractKey.includes(evidenceKey)) return true

  // 证据可能是原文的严格前缀（原文在证据末尾接了别的内容）：
  // 只要"证据去掉首尾标点后"是"原文去掉首尾标点后"的子串，就算核实通过。
  // 这条不能省：合同条款几乎都是长句，模型必然会截断，末尾标点必然对不上。
  return stripEdgePunct(contractKey).includes(evidenceKey)
}

/**
 * 规整模型输出：校验证据、缺失证据的项强制降为 0。
 * @param {Array} dimensions 模型返回的维度数组
 * @param {string} contractText 待审合同全文
 * @returns {{dimensions: Array, missingEvidence: Array}}
 */
function normalizeJudgements(dimensions, contractText) {
  const byKey = new Map()
  for (const item of Array.isArray(dimensions) ? dimensions : []) {
    if (!item?.key) continue
    byKey.set(item.key, item)
  }
  const missingEvidence = []
  const result = RUBRIC.map(rubric => {
    const item = byKey.get(rubric.key)
    if (!item) {
      // 模型漏判这一项：不算它合规，按 0 处理并记为缺失
      missingEvidence.push({ key: rubric.key, label: rubric.label, reason: '模型未给出判定' })
      return { key: rubric.key, label: rubric.label, weight: rubric.weight, level: 0, evidence: '', reason: '模型未给出判定', verified: false }
    }
    const verified = verifyEvidence(item, contractText)
    let level = Number.isInteger(item.level) ? Math.max(0, Math.min(2, item.level)) : 0
    if (level > 0 && !verified) {
      // 摘不出可核对的原文 → 强制降为 0 并记录原因
      missingEvidence.push({ key: rubric.key, label: rubric.label, reason: '证据无法在合同原文中核实' })
      level = 0
    }
    return {
      key: rubric.key,
      label: rubric.label,
      weight: rubric.weight,
      level,
      evidence: verified ? String(item.evidence || '').trim() : '',
      reason: String(item.reason || '').trim(),
      verified
    }
  })
  return { dimensions: result, missingEvidence }
}

/**
 * 代码加总：分数 = Σ(权重 × 档位) / 2。
 *
 * 为什么除以 2：档位 0/1/2 对应「完全不符合 / 部分符合 / 符合」，
 * 除以 2 归一化到 0~100。这样「全部一致」= 100 分，「全部明显偏离」= 0 分。
 * @param {Array} dimensions
 * @returns {number}
 */
function sumScore(dimensions) {
  const total = RUBRIC.reduce((sum, r) => {
    const item = dimensions.find(d => d.key === r.key)
    return sum + r.weight * (item?.level ?? 0)
  }, 0)
  return Math.round((total / 2) * 100) / 100
}

/**
 * 风险等级判定。
 *
 * 与招聘场景一样，结论用词刻意避开终局裁定——
 * 法务看到「不可签」会以为系统替他做了决定，而系统的职责只是筛出需要人看的偏离项。
 * @param {number} score
 * @returns {{verdict: string, level: string}}
 */
function decideVerdict(score) {
  if (score >= 85) return { verdict: '与公司标准基本一致，建议法务复核后签署', level: 'low' }
  if (score >= 60) return { verdict: '存在多处偏离标准，建议逐条人工复核后再签署', level: 'medium' }
  return { verdict: '与公司标准偏离较大，必须逐条人工复核，不建议直接签署', level: 'high' }
}

/**
 * 渲染成给模型/用户看的文本。
 * 末尾固定带人工复核声明——与招聘场景的人工复核声明同一个用意。
 */
function renderText(result) {
  const lines = []
  lines.push(`合同「${result.contractId}」与公司标准「${result.standardId}」的条款比对结果：`)
  lines.push(`合规得分：${result.score} / 100`)
  lines.push(`风险等级：${result.verdict}`)
  lines.push('')
  for (const dim of result.dimensions) {
    const levelText = dim.level === 2 ? '一致' : dim.level === 1 ? '可控偏离' : '明显偏离'
    lines.push(`【${dim.label}】${levelText}（${dim.weight}%）`)
    if (dim.evidence) {
      lines.push(`  合同原文：${dim.evidence}`)
    } else {
      lines.push(`  合同原文：未能在合同中找到对应条款`)
    }
    if (dim.reason) lines.push(`  说明：${dim.reason}`)
    lines.push('')
  }
  if (result.missingEvidence.length) {
    lines.push('注意：以下维度的判定缺少可核对的合同原文，已按最保守处理（记 0 分）：')
    for (const m of result.missingEvidence) {
      lines.push(`  - ${m.label}：${m.reason}`)
    }
    lines.push('')
  }
  lines.push('以上结果由 AI 对照公司标准模板逐项比对生成，仅供法务参考，不构成法律意见，也不能替代人工审阅。')
  return lines.join('\n')
}

/**
 * 合并两路检索结果并去重。
 * 为什么要去重：同一段内容可能同时被「维度相关」和「事实相关」两路命中，
 * 不去重会让模型看到重复内容，白占上下文还可能误判成"多个地方都写了"。
 */
function mergeChunks(primary, secondary) {
  const seen = new Set()
  const out = []
  for (const item of [...(primary || []), ...(secondary || [])]) {
    if (!item?.content) continue
    const key = item.content.slice(0, 120)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
  }
  return out
}

/**
 * 审查一份合同。
 *
 * @param {object} args
 * @param {string} args.contractId 待审合同编号
 * @param {string} args.standardId 公司标准模板编号
 * @param {string} [args.query] 检索关键词
 * @param {string} [args.userId] 数据隔离：只检索当前用户可见的材料
 * @returns {Promise<object>} 结构化审查结果
 */
async function scoreContractAgainstStandard({ contractId, standardId, query = '付款 违约责任 合同期限 知识产权 争议解决', userId }) {
  // 两路检索必须带 filter：不带会召回别的合同，审查对象就错了
  const [contractChunks, standardChunks] = await Promise.all([
    searchVector(query, CHUNKS_PER_SIDE, { contractId }, userId),
    searchVector(query, CHUNKS_PER_SIDE, { clauseId: standardId }, userId)
  ])

  // 材料缺失是"有效信息"而不是异常：如实告诉调用方缺什么
  if (!contractChunks.length) {
    return { ok: false, text: `知识库中没有找到合同「${contractId}」的内容，请先上传合同并标记 contractId=${contractId}` }
  }
  if (!standardChunks.length) {
    return { ok: false, text: `知识库中没有找到公司标准模板「${standardId}」，请先上传标准模板并标记 clauseId=${standardId}` }
  }

  const contractAll = contractChunks
  const standardAll = standardChunks
  const contractText = contractAll.map((item, i) => `[合同片段${i + 1}] ${item.content}`).join('\n\n')
  const standardText = standardAll.map((item, i) => `[标准片段${i + 1}] ${item.content}`).join('\n\n')

  const { output } = await generateText({
    model: modelProvider.createProvider(process.env.DEEPSEEK_API_KEY)(MODEL_JUDGE),
    output: Output.object({ schema: judgeSchema }),
    prompt: buildPrompt({ contractId, standardId, contractText, standardText }),
    temperature: 0 // 温度 0：评测的是"同一份材料是否稳定给出同一结论"
  })

  const { dimensions, missingEvidence } = normalizeJudgements(output.dimensions, contractText)
  const score = sumScore(dimensions)
  const { verdict, level } = decideVerdict(score)

  const result = { ok: true, contractId, standardId, score, verdict, riskLevel: level, dimensions, missingEvidence }
  result.text = renderText(result)
  result.sources = [...contractAll, ...standardAll].map(item => ({
    fileName: item.fileName,
    score: item.score,
    content: item.content,
    sourceType: 'knowledge',
    chunkIndex: item.chunkIndex
  }))
  return result
}

module.exports = {
  scoreContractAgainstStandard,
  RUBRIC,
  modelId: MODEL_JUDGE,
  // 导出内部函数是为了做单元测试：
  // verifyEvidence 是整个反幻觉机制的核心，也是最容易出错的一块
  // （首尾标点差异曾导致真证据被误杀）。不导出就只能靠端到端测试间接观察，
  // 而端到端失败时很难定位到底是哪一层的问题。
  verifyEvidence,
  normalizeJudgements,
  sumScore,
  decideVerdict
}
