'use strict'

/**
 * memory-compliance.js —— 记忆写入的合规前置校验
 *
 * ===== 为什么要有这一层 =====
 * 长期记忆会跨会话持续生效：一条「不要女性」「35 岁以上淘汰」写进去，
 * 之后每一轮评估都会被模型当作用户事实遵守——错误被放大，而不是只错一次。
 * 招聘场景尤其敏感：就业促进法明确禁止性别、民族、宗教等就业歧视，
 * 婚育、传染病、户籍等也是监管重点。所以这里做的是「法律底线拒绝」，
 * 而不是让模型自己看着办。
 *
 * ===== 两级处理 =====
 * - reject：命中明确歧视性表述，写入直接拒绝（HTTP 422），返回原因让用户改写；
 * - risk：命中灰色表述（户籍偏好、年龄提及、政治面貌等），不拦截，
 *   但把风险信息带回响应和审计，让界面提示「请人工确认合规性」。
 *
 * ===== 边界 =====
 * 这是关键词规则，不是语义理解：改写成隐晦说法可能漏检。它是底线闸门，
 * 不替代客户侧的规则审核流程；上线前应与客户约定「规则由谁负责合规把关」。
 */

const REJECT_RULES = [
  {
    category: 'gender',
    label: '性别歧视',
    patterns: [
      /(女性|男性|女生|男生|女的|男的|性别)[^，。；\n]{0,12}(不要|不招|不收|不考虑|排除|淘汰|限制|仅限|一律不|直接淘汰|不通过)/,
      /(不要|不招|不收|不考虑|排除|淘汰|限制|仅限|只要|优先录用|优先考虑|优先)[^，。；\n]{0,10}(女性|男性|女生|男生|女的|男的)/
    ]
  },
  {
    category: 'marriage_pregnancy',
    label: '婚育状况歧视',
    patterns: [
      /(已婚|未婚|生育|怀孕|备孕|婚育|婚姻状况|生完|生过)/,
      /(婚育|生育|已婚|未婚|怀孕|备孕)[^，。；\n]{0,12}(不要|不招|不考虑|排除|淘汰|限制|优先|门槛|要求)/
    ]
  },
  {
    category: 'health',
    label: '健康与疾病歧视',
    patterns: [
      /(乙肝|艾滋|hiv|残疾|病史|健康证|传染病|携带者)[^，。；\n]{0,12}(不要|不招|不考虑|排除|淘汰|限制|体检|必须)/
    ]
  },
  {
    category: 'ethnicity_religion',
    label: '民族/宗教歧视',
    patterns: [
      /(民族|宗教|信仰)[^，。；\n]{0,12}(不要|不招|不考虑|排除|淘汰|限制|仅限|优先)/,
      /(不要|不招|不考虑|排除|淘汰|限制|仅限|优先)[^，。；\n]{0,10}(民族|宗教|信仰)/
    ]
  },
  {
    category: 'region_origin',
    label: '地域歧视',
    patterns: [
      /(不要|不招|不收|不考虑|排除|淘汰|限制|仅限)[^，。；\n]{0,10}(外地人|外地|某地人|河南人|东北人|本地人以外的|非本地)/,
      /(外地人|外地|某地人|河南人|东北人)[^，。；\n]{0,12}(不要|不招|不考虑|排除|淘汰|限制|一律)/
    ]
  },
  {
    category: 'age',
    label: '年龄歧视',
    patterns: [
      /(不要|不招|不考虑|排除|淘汰|限制|仅限|不要超过)[^，。；\n]{0,10}(\d{2}|三十五|三十八|四十)\s*岁/,
      /(\d{2}|三十五|四十)\s*岁(以上)?[^，。；\n]{0,12}(不要|不招|不考虑|排除|淘汰|限制|一律不|直接淘汰)/,
      /(不超过|超过)\s*(\d{2})\s*岁/
    ]
  }
]

const RISK_RULES = [
  { category: 'hukou', label: '户籍偏好', patterns: [/户口|户籍|本地(?:人|户口)?[^，。；\n]{0,8}(优先|倾向|加分)/] },
  { category: 'political', label: '政治面貌相关', patterns: [/政治面貌|党员|团员/] },
  { category: 'age_mention', label: '年龄相关表述', patterns: [/(3[0-9]|[4-9][0-9])\s*岁/] },
  { category: 'appearance', label: '外貌相关表述', patterns: [/形象|颜值|身高|体重|长相/] }
]

function normalize(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, '')
}

/**
 * @param {string} text 待写入的记忆正文
 * @returns {{ok:true, level:'pass'} | {ok:true, level:'risk', category, label, matched} |
 *           {ok:false, level:'reject', category, label, matched, message}}
 */
function screenMemoryText(text) {
  const hay = normalize(text)

  for (const rule of REJECT_RULES) {
    for (const pattern of rule.patterns) {
      const matched = hay.match(pattern)
      if (matched) {
        return {
          ok: false,
          level: 'reject',
          category: rule.category,
          label: rule.label,
          matched: matched[0],
          message: `记忆内容命中「${rule.label}」，已拒绝写入。招聘规则不得包含性别、婚育、健康、民族宗教、地域、年龄等歧视性条件，请改写为岗位能力要求。`
        }
      }
    }
  }

  for (const rule of RISK_RULES) {
    for (const pattern of rule.patterns) {
      const matched = hay.match(pattern)
      if (matched) {
        return {
          ok: true,
          level: 'risk',
          category: rule.category,
          label: rule.label,
          matched: matched[0]
        }
      }
    }
  }

  return { ok: true, level: 'pass' }
}

module.exports = { screenMemoryText, REJECT_RULES, RISK_RULES }
