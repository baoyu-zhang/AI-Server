/**
 * 场景注册表 —— 把「业务场景」和「平台底座」解耦的��一入口。
 *
 * ===== 为什么要有这个文件 =====
 *
 * 改造前，业务字段（docType / jobId / candidateId）是硬编码在底座三处的：
 *   ① rag-vector.js 的 batchInsertEmbedding 白名单（只写这四个字段）
 *   ② rag-vector.js 的 getCandidates / getJobs（按 candidateId / jobId 聚合）
 *   ③ index.js 的 parseDocBiz（校验规则写死"简历必须带 candidateId"）
 * 结果是：换一个行业（比如从招聘换到合同审查），必须去改底座代码。
 * 这在私有化交付里是致命的——每个客户都要动一次核心代码，交付成本和风险都压不下去。
 *
 * ===== 解法 =====
 *
 * 把「业务字段叫什么、允许多少种文档类型、某类文档必须带哪个业务 id」
 * 抽成**场景定义**（scenario）。底座只认几个通用概念：
 *   - bizFields：业务 id 字段的清单（招聘是 jobId/candidateId，合同审查是 contractId）
 *   - bizAttributes：业务属性字段的清单（订单场景是 amountCents/customerTier）
 *   - docTypes：该场景允许的文档类型枚举
 *   - requiredField：某类文档必须携带的业务 id 字段
 *
 * ===== bizFields 与 bizAttributes 的区别（订单场景逼出来的）=====
 *
 * 前两个场景（招聘、合同）只有「业务 id」一种字段：候选人 id、合同 id。
 * 订单场景不一样——一笔订单除了 id，还有**金额、客户等级**这类结构化属性。
 *
 * 这两类字段的处理方式不同：
 *   bizFields      —— 是实体的标识，按它聚合（列"有哪些订单"）、按它做隔离
 *   bizAttributes  —— 是实体的属性，不参与聚合，但要能检索、能展示、能参与风控计算
 *
 * 早先只有 bizFields 时，订单的金额/客户等级会被静默丢掉（不在白名单里）。
 * 所以第三类字段必须显式声明，不能靠"多传一点看看会不会生效"——
 * 那正是踩过的坑。
 *
 * 新增一个场景 = 新增一个 scenario 定义文件 + 一个工具插件文件，
 * 底座代码一行都不用动。这就是「一次开发，多次交付」的技术前提。
 *
 * ===== 为什么默认仍然是招聘 =====
 *
 * 招聘场景已经端到端验证过（真实客户 demo-client 跑通过完整闭环），
 * 换成别的会破坏已有行为。所以默认场景 = recruitment，
 * 由 SCENARIO 环境变量切换。不设环境变量时行为与改造前逐字节一致。
 *
 * ===== 兼容策略 =====
 *
 * 1. 白名单从「固定四个字段」改为「场景声明的字段 + 固定保留 userId」。
 *    userId 是数据隔离锚点，任何场景都不能去掉——去掉就等于没有权限隔离。
 * 2. 老数据（只有 docType/jobId/candidateId，没有新字段）照常能检索：
 *    元数据里没有的字段就是 undefined，matchesFilter 匹配不上而已，不报错。
 * 3. DOC_TYPES 合并了所有场景的 docType 并集，保证老调用方传 'resume' 仍然合法。
 */

const path = require('node:path') // getPersistenceFiles 解析环境变量覆盖后的存储文件 basename

// ========== 场景定义表 ==========
// 每个场景必须声明：
//   id：场景标识，SCENARIO 环境变量用这个值选中
//   label：中文名，用于日志和健康检查展示
//   bizFields：业务 id 字段清单（不含 userId，那是隔离锚点，永远保留）
//   docTypes：该场景允许的文档类型
//   required：{ docType: 必填业务字段名 }，表示这类文档必须带这个 id
//   entityField：该场景的主实体字段名（合同审查是 contractId），
//               用于「列出某类实体」的通用工具

const SCENARIOS = {
  recruitment: {
    id: 'recruitment',
    label: '招聘简历初筛',
    bizFields: ['jobId', 'candidateId'],
    // 业务属性字段：招聘场景没有额外的结构化属性，留空即可
    bizAttributes: [],
    docTypes: ['resume', 'jd', 'policy', 'other'],
    // 中文标签：前端下拉框直接用，避免前端再维护一份「枚举 → 显示名」的映射
    docTypeLabels: {
      resume: '简历',
      jd: '岗位 JD',
      policy: '公司制度 / 规范',
      other: '其他文档'
    },
    // 业务 id 字段的显示名，前端表单提示用
    bizFieldLabels: {
      candidateId: '候选人标识',
      jobId: '岗位标识'
    },
    required: {
      resume: 'candidateId',
      jd: 'jobId'
    },
    // 主实体字段：listCandidates 这类「列出实体清单」工具按它聚合
    entityField: 'candidateId',
    // 次实体字段（对照物）：listJobs 按它聚合
    referenceField: 'jobId',
    // 主实体的文档类型：列对照物时要排除它
    // （简历也可以标 jobId 表示"投的是这个岗"，不排除的话一个岗位的片段数会混进几十段简历正文）
    entityDocType: 'resume',
    // 对照物的文档类型
    referenceDocType: 'jd',
    // 业务接口路径：前端据此拉实体清单，不用把 /api/candidates 写死在组件里。
    // 插件提供的路由由 scenario-tools/recruitment.js 注册。
    entityEndpoint: '/api/candidates',
    referenceEndpoint: '/api/jobs',
    // 实体清单里返回的展示字段名（前端按这两个字段取值渲染下拉项）
    entityLabelField: 'name',
    referenceLabelField: 'jobId',
    // 业务面板：前端据此决定渲染哪个业务页签。
    // 数据驱动而不是在前端写 if (场景 === 'recruitment')——
    // 场景变多之后那种写法会越来越长，也容易漏掉新场景。
    businessPanel: 'candidates',
    // 业务数据的持久化文件（相对 APP_DATA_DIR 根目录）：场景的业务状态不在 SQLite 里，
    // 是独立 JSON。备份/恢复的清单由 getPersistenceFiles() 从这里统一导出——
    // 之前 backup.js 手写这份清单，新场景上线就漏（contracts.json/orders.json
    // 第一次实测就没进备份）。新增场景时必须在这里声明。
    // env：对应 store 里的环境变量覆盖（与 scenario-tools/*/xxx-store.js 保持一致）
    storeFile: { default: 'candidates.json', env: 'CANDIDATES_STORE_FILE' }
  },

  contract: {
    id: 'contract',
    label: '合同条款审查',
    // 关键差异：业务字段名与招聘完全不同，证明字段是可配置的而非写死的
    bizFields: ['contractId', 'clauseId'],
    // 合同场景同样只有 id，没有额外的结构化属性
    bizAttributes: [],
    docTypes: ['contract', 'standard', 'policy', 'other'],
    docTypeLabels: {
      contract: '合同正文',
      standard: '标准模板 / 审查基准',
      policy: '制度 / 规范',
      other: '其他文档'
    },
    bizFieldLabels: {
      contractId: '合同标识',
      clauseId: '条款 / 模板标识'
    },
    required: {
      contract: 'contractId'
    },
    entityField: 'contractId',
    // 次实体字段（对照物）：标准模板按 clauseId 聚合
    referenceField: 'clauseId',
    // 主实体类型 = 'contract'：列标准模板时要排除合同自身的片段
    // （合同正文也可能带 clauseId，不排除的话一个模板的"片段数"里会混进几十段合同正文）
    entityDocType: 'contract',
    // 对照物类型 = 'standard'
    referenceDocType: 'standard',
    entityEndpoint: '/api/contracts',
    referenceEndpoint: '/api/standards',
    entityLabelField: 'name',
    referenceLabelField: 'clauseId',
    // 合同场景暂时没有独立业务面板（前端只有「文档」页签）
    businessPanel: '',
    // 合同审查结果落 contracts.json（见 scenario-tools/contract/contracts-store.js）
    storeFile: { default: 'contracts.json', env: 'CONTRACTS_STORE_FILE' }
  },

  // 第三个场景：刻意挑的「不同形态」压力测试样本。
  // 前两个场景（招聘、合同）都是「上传文档 → 按文档打分」，
  // 只有两个样本时说「架构可复制」可能只是恰好适配了这两个。
  // 订单的主体是**结构化数据**（金额、客户等级、履约状态），文档只是订单快照附件——
  // 如果底座只支持文档进文档出，这个场景会立刻露馅。
  order: {
    id: 'order',
    label: '订单风险审查',
    bizFields: ['orderId', 'policyId'],
    // 订单场景的结构化属性：这两类字段不是 id，但必须能存能查能算。
    // 金额存「分」的整数（杜绝浮点误差），客户等级用于额度系数换算。
    bizAttributes: ['amountCents', 'customerTier'],
    docTypes: ['order', 'policy', 'other'],
    docTypeLabels: {
      order: '订单材料',
      policy: '订单制度 / 审核规则',
      other: '其他文档'
    },
    bizFieldLabels: {
      orderId: '订单标识',
      policyId: '制度标识'
    },
    required: {
      order: 'orderId'
    },
    entityField: 'orderId',
    referenceField: 'policyId',
    entityDocType: 'order',
    referenceDocType: 'policy',
    entityEndpoint: '/api/orders',
    referenceEndpoint: '/api/order-policies',
    entityLabelField: 'name',
    referenceLabelField: 'policyId',
    // 订单场景的业务面板：订单清单（替代招聘场景的候选人清单）
    businessPanel: 'orders',
    // 订单主体是结构化数据，落 orders.json（见 scenario-tools/order/orders-store.js）
    storeFile: { default: 'orders.json', env: 'ORDERS_STORE_FILE' }
  },

  // 第四个场景：视角反转——服务的是应聘者本人，不是 HR。
  // 故意复用 candidateId / jobId 两个字段名：文档解析、RAG 过滤、userId 隔离
  // 全部可以直接复用，业务差异只在插件的提示词和 JSON 业务表里。
  // 字段名对使用者不可见：bizFieldLabels 把它们显示成「简历标识 / 岗位标识」。
  jobseeker: {
    id: 'jobseeker',
    label: '求职简历与面试助手',
    bizFields: ['candidateId', 'jobId'],
    bizAttributes: [],
    docTypes: ['resume', 'jd', 'other'],
    docTypeLabels: {
      resume: '我的简历',
      jd: '目标岗位 JD',
      other: '其他材料'
    },
    bizFieldLabels: {
      candidateId: '简历标识',
      jobId: '岗位标识'
    },
    required: {
      resume: 'candidateId',
      jd: 'jobId'
    },
    entityField: 'candidateId',
    referenceField: 'jobId',
    entityDocType: 'resume',
    referenceDocType: 'jd',
    // 这两个端点由 jobseeker 插件注册，字段名与上面两个 Field 对应
    entityEndpoint: '/api/resumes',
    referenceEndpoint: '/api/jobs',
    entityLabelField: 'name',
    referenceLabelField: 'jobId',
    // 独立业务面板：诊断 / 草稿 / 题目 / 练习记录
    businessPanel: 'jobseeker',
    storeFile: { default: 'jobseeker.json', env: 'JOBSEEKER_STORE_FILE' }
  }
}

const DEFAULT_SCENARIO = 'recruitment'

/**
 * 取当前生效的场景。
 * SCENARIO 环境变量未设或写了不存在的 id → 回落到默认场景（招聘）。
 * 不抛异常：场景配错不该让整个服务起不来，最多退回到已验证的行为。
 * @returns {object} 场景定义对象
 */
function getScenario() {
  const wanted = String(process.env.SCENARIO || '').trim()
  if (wanted && SCENARIOS[wanted]) return SCENARIOS[wanted]
  if (wanted) {
    console.warn(`[scenario] 未知场景「${wanted}」，回落到默认场景 ${DEFAULT_SCENARIO}`)
  }
  return SCENARIOS[DEFAULT_SCENARIO]
}

/**
 * 当前场景允许写入的元数据字段白名单。
 * 固定包含 userId —— 它是数据隔离锚点，不是业务字段，任何场景都不能去掉。
 *
 * 包含三类：
 *   bizFields      —— 业务 id（候选人 id、订单 id）
 *   bizAttributes  —— 业务属性（订单的金额、客户等级）
 *   userId         —— 隔离锚点，固定保留
 *
 * 为什么要把属性字段也放进白名单：早先只有 bizFields 时，
 * 订单的金额/客户等级在入库环节被静默丢掉——
 * 接口返回 200，但字段是 null，看起来像"前端没传"，
 * 实际是底座的白名单根本没放行。**静默丢字段比报错更难查。**
 * @returns {string[]} 字段名数组
 */
function getBizFieldWhitelist() {
  const scenario = getScenario()
  // 去重：万一某场景把 userId 也写进 bizFields
  return Array.from(new Set([
    ...scenario.bizFields,
    ...(scenario.bizAttributes || []),
    'userId'
  ]))
}

/**
 * 所有场景的 docType 并集。
 * 为什么要并集而不是当前场景的：老调用方（前端、评测脚本）传的 'resume'
 * 在切到合同场景后仍然要能传，否则历史数据管理界面会坏掉。
 * @returns {string[]}
 */
function getAllDocTypes() {
  const set = new Set()
  for (const s of Object.values(SCENARIOS)) {
    for (const t of s.docTypes) set.add(t)
  }
  return Array.from(set)
}

/**
 * 校验上传请求的业务标签，返回规范化后的字段。
 * 校验规则来自当前场景的 required 声明——换场景不用改这里。
 * @param {object} body 请求体（表单字段）
 * @returns {object} 规范化后的业务字段
 * @throws {Error} 校验不通过
 */
function parseScenarioBiz(body) {
  const scenario = getScenario()
  const biz = {}

  // docType：必须是某个场景声明过的类型，否则忽略（不报错，保持老行为）
  const wantedType = String(body?.docType || '').trim()
  if (getAllDocTypes().includes(wantedType)) biz.docType = wantedType

  // 业务 id 字段：按当前场景的 bizFields 清单逐个读取
  for (const field of scenario.bizFields) {
    const value = String(body?.[field] || '').trim()
    if (value) biz[field] = value
  }

  // 业务属性字段：与 id 同源传入，但语义不同（订单的金额、客户等级）。
  // 它们不进「按 id 聚合」那条路，但要能存进 metadata 供检索与展示。
  for (const field of scenario.bizAttributes || []) {
    const raw = body?.[field]
    if (raw === undefined || raw === null || raw === '') continue
    // 数字型属性统一转数字并去掉空白；非数字原样保留字符串
    const num = Number(raw)
    biz[field] = Number.isFinite(num) ? num : String(raw).trim()
  }

  // 必填校验：某类文档必须带它对应的业务 id
  const requiredField = scenario.required[biz.docType]
  if (requiredField && !biz[requiredField]) {
    const label = biz.docType === 'resume' ? '简历' : biz.docType === 'jd' ? '岗位 JD' : biz.docType
    throw new Error(`${label}必须带 ${requiredField}（${scenario.label}的业务标识）`)
  }

  return biz
}

/**
 * 供健康检查与前端展示：当前场景的概况。
 * @returns {object}
 */
function describeScenario() {
  const s = getScenario()
  return {
    id: s.id,
    label: s.label,
    bizFields: [...s.bizFields],
    // 业务属性字段：前端表单要按它渲染额外的输入框（订单的金额、客户等级）
    bizAttributes: [...(s.bizAttributes || [])],
    docTypes: [...s.docTypes],
    // 中文标签一并下发：前端不必再维护一份「枚举 → 显示名」映射，
    // 换场景时前端零改动就能显示正确的下拉项。
    docTypeLabels: { ...(s.docTypeLabels || {}) },
    bizFieldLabels: { ...(s.bizFieldLabels || {}) },
    // 哪些文档类型必须带哪个业务 id：前端据此决定显示哪个必填输入框
    required: { ...(s.required || {}) },
    // 业务接口路径：前端不硬编码 URL，换场景不用改前端代码
    entityEndpoint: s.entityEndpoint || '',
    referenceEndpoint: s.referenceEndpoint || '',
    entityLabelField: s.entityLabelField || 'name',
    referenceLabelField: s.referenceLabelField || s.referenceField,
    // 业务面板标识：前端按它决定渲染哪个业务页签（空字符串 = 没有独立业务面板）
    businessPanel: s.businessPanel || '',
    entityField: s.entityField,
    referenceField: s.referenceField
  }
}

/**
 * 所有场景业务数据的持久化文件清单（去重后的文件名，相对 APP_DATA_DIR 根目录）。
 *
 * 供 backup.js / restore.js 做整卷快照的根文件清单：**备份这份清单，恢复同一份**，
 * 两边不再各写一份——之前 backup 漏了 contracts.json/orders.json，就是
 * 清单跟场景定义脱节造成的，现在加场景只改注册表，备份自动跟上。
 *
 * 为什么取**全场景并集**而不是当前场景：部署可能切换过 SCENARIO，
 * 数据目录里还留着旧场景的 JSON；按当前场景挑文件会静默漏掉它们。
 * 备份多一点几 KB 的 JSON，比恢复时丢一整个场景的业务状态便宜得多。
 *
 * 环境变量覆盖过的存储文件按 basename 计入（与各 store 的实际落盘位置一致）。
 * 局限：若覆盖路径指向 APP_DATA_DIR 之外，整卷打包找不到该文件会自动跳过
 * （backup.js 的 existsSync 检查），不会报错，但也不会备到——这属于非常规配置。
 * @returns {string[]}
 */
function getPersistenceFiles() {
  const files = new Set()
  for (const s of Object.values(SCENARIOS)) {
    const decl = s.storeFile
    if (!decl) continue
    const overridden = decl.env ? process.env[decl.env] : ''
    files.add(overridden ? path.basename(overridden) : decl.default)
  }
  return Array.from(files)
}

module.exports = {
  SCENARIOS,
  DEFAULT_SCENARIO,
  getScenario,
  getBizFieldWhitelist,
  getAllDocTypes,
  parseScenarioBiz,
  describeScenario,
  getPersistenceFiles
}
