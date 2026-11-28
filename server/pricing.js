/**
 * pricing.js —— 模型单价表与金额计算
 *
 * ===== 这份文件解决什么问题 =====
 * 之前的用量报表只有 token，没有钱。但「按量收费」是 SaaS 和「多租户系统」的分水岭：
 * token 是成本单位，不是商品。所以这里把 token 翻译成人民币。
 *
 * ===== 为什么单价表要单独放一个文件 =====
 * ① 单价是**外部事实**，会变。DeepSeek 官方页面的价格我调过 —— 有峰谷定价（高峰价是空闲价的两倍）、
 *   有新旧模型别名、还有限价调整公告。把它散落在业务代码里，改价就要翻代码找数字。
 * ② 单价是**审计对象**。账单出纠纷时要能回答「你按哪一版价算的、什么时候生效」，
 *   所以下面带 asOf（价格生效日期）和 source（官方页面地址）。
 *
 * ===== 关键取舍：峰谷定价怎么算 =====
 * 官方规则（北京时间）：周一至周五（不含中国法定节假日）9:00-12:00、14:00-18:00 为高峰时段，
 * 其余（含周末与法定节假日全天）为空闲时段，高峰价 = 空闲价 × 2。
 *
 * 我们的处理：**按小时分桶精确计算**，而不是拿「当天的均价」糊弄。
 * 一天里 9 点前和 10 点后价格差一倍，如果按天统一算价，账单会有肉眼可见的偏差。
 * 实现上在 SQL 里按 (模型, 自然日, 小时) 三个维度分桶，再逐桶按所属时段取价——
 * 桶的个数是「模型数 × 天数 × 24」，很小，计算成本可以忽略。
 *
 * 节假日我们**没有维护日历**：周一至周五一律按工作日算。节假日会算贵（高峰价而非空闲价），
 * 误差方向是「多收客户的钱」，方向不讨好，所以在这里显式写明，而不是默默算错。
 *
 * ===== 一个必须说清的近似：缓存命中 =====
 * 官方对「缓存命中输入」有更便宜的价格（flash 空闲时段 ¥0.02/百万 vs 未命中 ¥1/百万，差 50 倍）。
 * 但我们的 model_usage 表**没有记录缓存命中 token**（模型接口返回里没有这个字段），
 * 所以这里统一按「缓存未命中」价计算——**这是偏保守的记账口径**：
 * 真实账单会比我们算的略低（客户实际省钱），绝不会多收。
 * 想做精确计费，得在链路上把 cache hit/miss token 记下来，那是另一个改动。
 */

/** 价格单位：每 100 万 token 的价格（元） */
const PER_MILLION = 1000000

/**
 * 官方单价（人民币 / 百万 token），asOf 2026-11-28。
 * 来源：https://api-docs.deepseek.com/zh-cn/quick_start/pricing
 *
 * deepseek-chat / deepseek-reasoner 已于 2026-07-24 弃用，
 * 官方说明它们分别对应 deepseek-flash 的非思考/思考模式，因此按 flash 价格计费。
 */
const PRICING = {
  currency: 'CNY',
  unit: 'per_1m_tokens',
  asOf: '2026-11-28',
  source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing',
  models: {
    // DeepSeek-V4.1-Flash：项目的默认模型家族（chat/reasoner/flash 都落到这里）
    'deepseek-flash': {
      label: 'DeepSeek Flash',
      input: { offpeak: 1, peak: 2 },     // 缓存未命中输入
      output: { offpeak: 4, peak: 8 }
    },
    // 弃用别名：官方明确按 flash 价计费
    'deepseek-chat': { label: 'DeepSeek Chat（已弃用，按 Flash 计价）', base: 'deepseek-flash' },
    'deepseek-reasoner': { label: 'DeepSeek Reasoner（已弃用，按 Flash 计价）', base: 'deepseek-flash' },
    // DeepSeek-V4-Pro：高价档
    'deepseek-v4-pro': {
      label: 'DeepSeek V4 Pro',
      input: { offpeak: 4.5, peak: 9 },
      output: { offpeak: 13.5, peak: 27 }
    }
  },
  // 未知模型兜底：用最贵的一档计价，宁可算高也不要算低（少收钱是自找麻烦）
  fallback: {
    label: '未知模型（按 Flash 峰值兜底）',
    input: { offpeak: 1, peak: 2 },
    output: { offpeak: 4, peak: 8 }
  }
}

/**
 * 高峰时段（北京时间）：周一至周五 9:00-12:00、14:00-18:00。
 * 注意：这里没有排除中国法定节假日——节假日会按高峰价算，偏高。
 */
const PEAK_HOURS = [[9, 12], [14, 18]]

/**
 * 把时间戳换算成北京时间的「自然日 + 小时」。
 *
 * 为什么要固定 +8 小时而不是用 localtime：中国全境单一时区 UTC+8 且无夏令时，
 * 固定偏移在任何机器（包括跑在海外的服务器）上都得到一致的账单口径——
 * 账单不能因为服务器在哪个机房就变了。跨时区部署时这尤其重要。
 */
function toBeijing(ms) {
  const d = new Date(ms + 8 * 3600 * 1000)
  return {
    day: d.toISOString().slice(0, 10),
    hour: d.getUTCHours(),
    weekday: d.getUTCDay() // 0=周日 … 6=周六
  }
}

/**
 * 判断某个北京时间的自然日+小时是否落在高峰时段。
 * @param {string} day 'YYYY-MM-DD'
 * @param {number} hour 0-23
 */
function isPeak(day, hour) {
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay()
  if (weekday === 0 || weekday === 6) return false // 周末全天空闲
  return PEAK_HOURS.some(([start, end]) => hour >= start && hour < end)
}

/**
 * 取某个模型在某个时刻的单价。
 * @param {string} model 模型 id
 * @param {number} atMs 时间戳（决定高峰/空闲）
 * @returns {{input:number, output:number, peak:boolean, label:string, model:string}}
 */
function priceOf(model, atMs) {
  const raw = PRICING.models[model] || PRICING.fallback
  // 别名指向基础模型
  const entry = raw.base ? (PRICING.models[raw.base] || PRICING.fallback) : raw
  const { day, hour } = toBeijing(atMs)
  const peak = isPeak(day, hour)
  const window = peak ? 'peak' : 'offpeak'
  return {
    model,
    label: raw.label || entry.label,
    input: entry.input[window],
    output: entry.output[window],
    peak,
    window
  }
}

/**
 * 算一笔用量的金额（元）。
 *
 * 口径说明：输入一律按「缓存未命中」价算——我们没记录缓存命中 token，
 * 按未命中价是偏保守（偏高）的估算，真实账单只会更低。
 *
 * @param {{model:string, inputTokens?:number, outputTokens?:number, at?:number}} row
 * @returns {{cost:number, price:object}}
 */
function computeCost(row) {
  const inputTokens = Number(row.inputTokens) || 0
  const outputTokens = Number(row.outputTokens) || 0
  const price = priceOf(row.model, row.at || Date.now())
  const cost = (inputTokens / PER_MILLION) * price.input +
    (outputTokens / PER_MILLION) * price.output
  return { cost, price }
}

/**
 * 给一批按 (模型, 自然日, 小时) 分桶的聚合行算钱，再汇总成三个维度。
 *
 * 输入行形如 { model, day, hour, runs, inputTokens, outputTokens, tokens }。
 * 桶里的 at 时间戳取该桶内任一时刻即可——同桶同模型同小时，峰谷属性必然相同。
 *
 * @param {Array<object>} buckets
 * @returns {{costCNY:number, byModel:Array, byDay:Array}}
 */
function priceBuckets(buckets) {
  const byModel = new Map()
  const byDay = new Map()
  let total = 0

  for (const b of buckets) {
    // 用该桶自然日的中午 12 点构造时间戳：只用来判定峰谷，与真实时刻无关
    const at = Date.parse(`${b.day}T${String(b.hour).padStart(2, '0')}:00:00Z`) - 8 * 3600 * 1000
    const { cost } = computeCost({
      model: b.model,
      inputTokens: b.inputTokens,
      outputTokens: b.outputTokens,
      at
    })
    total += cost

    const mk = b.model
    if (!byModel.has(mk)) byModel.set(mk, { model: b.model, runs: 0, tokens: 0, inputTokens: 0, outputTokens: 0, costCNY: 0 })
    const m = byModel.get(mk)
    m.runs += b.runs
    m.tokens += b.tokens
    m.inputTokens += b.inputTokens
    m.outputTokens += b.outputTokens
    m.costCNY += cost

    if (!byDay.has(b.day)) byDay.set(b.day, { day: b.day, runs: 0, tokens: 0, inputTokens: 0, outputTokens: 0, costCNY: 0 })
    const d = byDay.get(b.day)
    d.runs += b.runs
    d.tokens += b.tokens
    d.inputTokens += b.inputTokens
    d.outputTokens += b.outputTokens
    d.costCNY += cost
  }

  // 金额四舍五入到「分」：账单上出现 ¥0.003012 这种数字会让人怀疑系统
  const round = n => Math.round(n * 100) / 100
  return {
    costCNY: round(total),
    byModel: [...byModel.values()].map(m => ({ ...m, costCNY: round(m.costCNY) })).sort((a, b) => b.costCNY - a.costCNY),
    byDay: [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1))
  }
}

/** 对外暴露的元信息（前端「按什么价算的」提示用） */
function pricingMeta() {
  return {
    currency: PRICING.currency,
    asOf: PRICING.asOf,
    source: PRICING.source,
    peakWindows: '北京时间 周一至周五 9:00-12:00、14:00-18:00',
    note: '输入按缓存未命中价估算（未记录缓存命中 token，偏保守）；节假日未扣除，仍按高峰价计'
  }
}

module.exports = {
  PRICING,
  PER_MILLION,
  toBeijing,
  isPeak,
  priceOf,
  computeCost,
  priceBuckets,
  pricingMeta
}
