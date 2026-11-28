/**
 * score-order.js —— 订单风险评估（订单场景的业务规则）
 *
 * ===== 这个文件是「换业务真实成本」的答案 =====
 *
 * 合同场景的 score-contract.js 是 406 行，招聘场景的 score-resume.js 是 450 行。
 * 这些行数里，**约一半是行业规则，一半是通用机制**：
 *
 *   通用机制（每个场景都要写一遍，或者复制过去改）：
 *     - verifyEvidence：证据是否真出自原文
 *     - buildPrompt：怎么把维度表拼成提示词
 *     - normalizeJudgements / sumScore / decideVerdict：输出规整与计分
 *     - 结构化输出 schema
 *
 *   行业规则（每个场景都不一样，必须重新想）：
 *     - RUBRIC：查哪几个维度、每个占多少权重、什么算合规
 *     - 提示词里给模型看的判定依据
 *     - 档位到结论的映射话术
 *
 * 换句话说：**机制可以复制，规则不能。** 规则就是行业 know-how，
 * 抄不来也得重新写。这就是面试时该跟客户说实话的地方。
 *
 * ===== 订单场景与合同场景的规则差异（这才是真正的行业差异）=====
 *
 * 合同审查：判断「条款是否偏离标准模板」，全是文本比对。
 * 订单风控：判断「这笔单该不该放行」，混合了三类判断：
 *   ① 文本类：订单备注有没有异常表述、有没有绕过审批的话术
 *   ② 结构化类：金额是否超阈值、客户等级是否匹配、是否重复下单
 *   ③ 跨文档类：这单的客户在别的订单里有没有异常记录
 *
 * 第 ② 类是订单独有的——合同场景里没有「金额超 50 万要二级审批」这种东西。
 * 这也验证了插件契约：结构化字段从 orders-store 来，文本从向量库来，
 * 两者在业务层汇合，而不是硬塞进同一个 metadata。
 */
const { tool } = require('ai')
const { z } = require('zod')
const { generateText, Output } = require('ai')
const { getEntities, getReferences } = require('../../rag-vector')

/**
 * 订单风控维度表。
 *
 * 权重合计 100。设计原则：
 *   - 金额维度权重最高（30）：这是订单风控最核心的量化信号
 *   - 客户与渠道各 20：身份类与渠道类风险
 *   - 履约与历史各 15：看履约能力与过往行为
 *   - 文本表述 20：留给模型从订单文本里发现"话术型"异常
 */
const RUBRIC = [
  {
    key: 'amount',
    label: '金额合理性',
    weight: 30,
    // 判定依据：金额规则由客户自己定，这里给的是通用骨架
    basis: '订单金额是否超过该客户等级与渠道的免审额度；金额档位是否与客户历史订单规模一致',
    levels: {
      2: '金额正常：低于免审额度，且与该客户历史订单规模相符',
      1: '金额偏高：略超免审额度，或与历史规模有偏差但可解释',
      0: '金额异常：显著超过免审额度，或与历史规模严重不符'
    }
  },
  {
    key: 'customer',
    label: '客户资质',
    weight: 20,
    basis: '客户等级与订单品类是否匹配；是否存在资质过期、身份存疑等表述',
    levels: {
      2: '资质正常：客户等级与品类匹配，无资质异常表述',
      1: '资质存疑：等级与品类基本匹配，但存在需要复核的表述',
      0: '资质异常：等级明显不符，或出现资质过期、无法核实等表述'
    }
  },
  {
    key: 'channel',
    label: '渠道与履约',
    weight: 20,
    basis: '下单渠道是否为已授权渠道；承诺的交付条件是否异常（如超长账期、指定仓库、绕过质检）',
    levels: {
      2: '渠道正常：来自已授权渠道，交付条件无异常',
      1: '渠道轻微异常：渠道可用但交付条件需确认',
      0: '渠道异常：非授权渠道，或出现绕过审批、指定特殊条件等表述'
    }
  },
  {
    key: 'history',
    label: '历史履约记录',
    weight: 15,
    basis: '该客户过往订单是否有频繁取消、逾期未付、集中退货等异常记录',
    levels: {
      2: '历史正常：无异常履约记录',
      1: '历史轻度异常：有零星异常但不成趋势',
      0: '历史重度异常：存在频繁取消、逾期或集中退货'
    }
  },
  {
    key: 'text',
    label: '文本与备注异常',
    weight: 15,
    basis: '订单备注、特殊要求里是否有绕过流程的话术（如"先发货后补审批""不用走风控"）',
    levels: {
      2: '文本正常：无绕过流程或口径矛盾的话术',
      1: '文本轻微异常：有需确认的表述但不构成明确绕过',
      0: '文本明显异常：出现明确的绕过审批、拆分订单、隐瞒信息等表述'
    }
  }
]

/**
 * 金额阈值（分）。这是订单场景最典型的"行业规则"——
 * 换到别的行业，这张表要按客户的实际额度重写。
 * 默认值只用于演示，接真实客户必须替换成客户自己的规则。
 */
const DEFAULT_LIMITS = {
  // 免审额度：低于此金额可直接放行
  freeApprovalCents: 500000, // 5000 元
  // 单笔硬上限：超过此金额一律高风险
  hardLimitCents: 5000000, // 50000 元
  // 客户等级对应的额度系数（乘在免审额度上）
  tierMultiplier: {
    普通客户: 1,
    重点客户: 5,
    战略客户: 20
  }
}

/**
 * 计算某笔订单的免审额度。
 * @param {number} amountCents 金额（分）
 * @param {string} customerTier 客户等级
 * @param {object} limits 阈值配置
 * @returns {number} 免审额度（分）
 */
function freeApprovalLimit(amountCents, customerTier, limits = DEFAULT_LIMITS) {
  const multiplier = limits.tierMultiplier?.[customerTier] || 1
  return Math.round(limits.freeApprovalCents * multiplier)
}

/**
 * 证据核验：模型摘的 evidence 必须真的出现在订单文本里。
 *
 * 与合同场景的 verifyEvidence 同一套机制（允许首尾标点差异，中间逐字一致）。
 * 这是从合同场景学到的教训直接复用——反幻觉机制不用重新发明。
 *
 * @param {string} evidence
 * @param {string} orderText
 * @returns {boolean}
 */
function verifyEvidence(evidence, orderText) {
  const ev = String(evidence || '').trim()
  if (!ev) return false
  const normalize = (s) => s.replace(/\s+/g, '').replace(/[「」“”"'’]/g, '')
  const stripEdgePunct = (s) => s
    .replace(/^[，。；：、！？,.;:!?…]+/, '')
    .replace(/[，。；：、！？,.;:!?…]+$/, '')
  const evKey = stripEdgePunct(normalize(ev))
  if (evKey.length < 4) return false
  const textKey = normalize(orderText)
  if (textKey.includes(evKey)) return true
  return stripEdgePunct(textKey).includes(evKey)
}

/**
 * 结构化输出的 schema。
 * 与合同场景一致：只让模型判档位，分数由代码按权重算。
 */
const AssessmentSchema = z.object({
  dimensions: z.array(
    z.object({
      key: z.enum(RUBRIC.map(r => r.key)).describe('维度标识，必须用给定的英文 key'),
      level: z.number().int().min(0).max(2).describe('风险档位：0=明显异常，1=需复核，2=正常'),
      evidence: z.string().describe('订单材料中的原文片段，必须逐字引用；找不到依据就留空字符串'),
      reason: z.string().describe('一句话说明为什么判这个档位')
    })
  ).describe('每个维度的判定结果，五个维度都要有')
})

/**
 * 构建提示词。
 * @param {object} params
 */
function buildPrompt({ orderId, orderText, contextText, limits }) {
  const dims = RUBRIC.map(d =>
    `- ${d.key}（${d.label}，权重 ${d.weight}%）\n  判定依据：${d.basis}\n` +
    `  2=正常：${d.levels[2]}\n  1=需复核：${d.levels[1]}\n  0=明显异常：${d.levels[0]}`
  ).join('\n')

  const thresholdText = [
    `免审额度基准：${limits.freeApprovalCents} 分（${limits.freeApprovalCents / 100} 元），`,
    `按客户等级系数换算：${Object.entries(limits.tierMultiplier).map(([k, v]) => `${k}×${v}`).join('、')}；`,
    `单笔硬上限：${limits.hardLimitCents} 分（${limits.hardLimitCents / 100} 元），超过即为高风险。`
  ].join('')

  return `你是订单风控审查助手。任务是对一张订单做风险评估，判断它是否应该放行。

订单编号：${orderId}

【订单材料】
${orderText}

【该客户的其他订单材料（用于判断历史履约）】
${contextText || '（没有其他订单材料）'}

【阈值规则】
${thresholdText}

【审查维度】
${dims}

【输出要求】
1. 五个维度都要给出判定，不确定就给 level=1 并在 reason 里说明依据不足。
2. evidence 必须是【订单材料】里的原文，逐字摘录。
   找不到对应依据 → evidence 留空字符串，不要从其他订单材料里抄，也不要自己编。
3. reason 用一句话说明为什么判这个档位。
4. 只做「风险评估」，不要下放行/拦截的最终决策结论，也不要给商务建议。`
}

/**
 * 规整模型输出：校验证据，缺失证据的项强制降为 0。
 * @param {Array} dimensions
 * @param {string} orderText
 * @returns {{dimensions: Array, missingEvidence: Array}}
 */
function normalizeJudgements(dimensions, orderText) {
  const missingEvidence = []
  const result = RUBRIC.map(rubric => {
    const item = (Array.isArray(dimensions) ? dimensions : [])
      .find(d => d && d.key === rubric.key)
    if (!item) {
      missingEvidence.push({ key: rubric.key, label: rubric.label, reason: '模型未给出判定' })
      return { key: rubric.key, label: rubric.label, weight: rubric.weight, level: 0, evidence: '', reason: '模型未给出判定', verified: false }
    }
    const level = Math.max(0, Math.min(2, Number(item.level) || 0))
    const evidence = String(item.evidence || '').trim()
    const verified = verifyEvidence(evidence, orderText)
    if (!verified) {
      missingEvidence.push({
        key: rubric.key,
        label: rubric.label,
        reason: evidence ? '证据无法在订单原文中核实' : '未提供原文依据'
      })
      // 证据核不上就强制降为 0：这是反幻觉的唯一硬闸
      return {
        key: rubric.key, label: rubric.label, weight: rubric.weight,
        level: 0, evidence, reason: item.reason || '', verified: false
      }
    }
    return {
      key: rubric.key, label: rubric.label, weight: rubric.weight,
      level, evidence, reason: String(item.reason || ''), verified: true
    }
  })
  return { dimensions: result, missingEvidence }
}

/**
 * 按权重算总分。0~100，越高越安全（100 = 完全正常）。
 * 与合同场景同一个设计：分数由代码算，不让模型直接给分，保证可复现可解释。
 * @param {Array} dimensions
 * @returns {number}
 */
function sumScore(dimensions) {
  let total = 0
  let weightSum = 0
  for (const d of dimensions || []) {
    const weight = Number(d.weight) || 0
    weightSum += weight
    total += (Number(d.level) || 0) * weight
  }
  if (!weightSum) return 0
  return Math.round((total / (weightSum * 2)) * 100)
}

/**
 * 由分数定风险等级与结论话术。
 * @param {number} score
 * @returns {{riskLevel: string, verdict: string}}
 */
function decideVerdict(score) {
  if (score >= 80) {
    return { riskLevel: '低风险', verdict: '风险可控，建议按正常流程放行' }
  }
  if (score >= 50) {
    return { riskLevel: '中风险', verdict: '存在需复核的偏离项，建议人工复核后再放行' }
  }
  return { riskLevel: '高风险', verdict: '存在明显异常项，建议拦截并转风控负责人处理' }
}

/**
 * 主入口：评估一张订单的风险。
 * @param {object} params
 * @param {string} params.orderId
 * @param {string} params.userId
 * @param {object} [params.limits]
 * @returns {Promise<object>}
 */
async function assessOrder({ orderId, userId, limits = DEFAULT_LIMITS }) {
  const id = String(orderId || '').trim()
  if (!id) return { ok: false, text: '缺少 orderId' }

  // 从向量库取订单材料（与合同场景同一条路径）
  const orders = await getEntities(userId)
  const hit = orders.find(o => o.key === id)
  if (!hit) {
    return { ok: false, text: `知识库里没有找到订单 ${id} 的材料，请先上传该订单并标记 orderId` }
  }

  // 取该订单的历史材料（其他订单），用于「历史履约记录」维度
  const refs = await getReferences(userId)
  const contextText = refs
    .slice(0, 3)
    .map(r => `【${r.fileName || r.key}】\n${r.text || ''}`)
    .join('\n\n')

  const orderText = hit.text || ''
  const { text, resolved } = await generateText({
    model: 'chat-model',
    output: Output.object({ schema: AssessmentSchema }),
    prompt: buildPrompt({ orderId: id, orderText, contextText, limits })
  }).catch(async (err) => {
    // 结构化输出失败时退回纯文本解析：宁可给粗结论，也不要整个功能不可用
    console.warn('[orders] 结构化输出失败，退回文本模式：', err?.message)
    return { text: '', resolved: null }
  })

  let parsed = text
  if (resolved && typeof resolved === 'object') {
    parsed = resolved
  } else {
    // 文本模式兜底：从输出里抠 JSON
    const match = String(text || '').match(/\{[\s\S]*\}/)
    if (match) {
      try { parsed = JSON.parse(match[0]) } catch { parsed = { dimensions: [] } }
    } else {
      parsed = { dimensions: [] }
    }
  }

  const { dimensions, missingEvidence } = normalizeJudgements(parsed.dimensions, orderText)
  const score = sumScore(dimensions)
  const { riskLevel, verdict } = decideVerdict(score)

  const lines = dimensions.map(d => {
    const mark = d.level === 2 ? '正常' : d.level === 1 ? '需复核' : '明显异常'
    const flag = d.verified ? '' : '（证据未通过核实，按异常计）'
    const ev = d.evidence ? `原文依据：「${d.evidence}」` : '无原文依据'
    return `- ${d.label}（权重 ${d.weight}%）：${mark}${flag}｜${d.reason}｜${ev}`
  })

  const textOut = [
    `订单 ${id} 风险评估：${score} 分（满分 100，越高越安全）`,
    `风险等级：${riskLevel}`,
    `结论：${verdict}`,
    '',
    '分项判定：',
    ...lines,
    missingEvidence.length ? `\n注意：${missingEvidence.length} 个维度未能核实原文依据，已按最保守档位计分。` : ''
  ].filter(Boolean).join('\n')

  return {
    ok: true,
    text: textOut,
    score,
    verdict,
    riskLevel,
    dimensions,
    missingEvidence
  }
}

module.exports = {
  RUBRIC,
  DEFAULT_LIMITS,
  freeApprovalLimit,
  verifyEvidence,
  normalizeJudgements,
  sumScore,
  decideVerdict,
  buildPrompt,
  assessOrder
}
