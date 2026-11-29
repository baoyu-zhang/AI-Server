/**
 * 订单场景工具插件。
 *
 * ===== 这是「第三个场景」，用来回答「换业务是不是真容易」 =====
 *
 * 前两个场景（招聘、合同）都是「上传文档 → 按文档打分」这一种形态，
 * 只有两个样本时，说「架构可复制」还可能只是恰好适配了这两个。
 *
 * 订单场景是刻意挑的**不同形态**：它的主体是结构化数据
 * （金额、客户等级、履约状态），文档只是订单快照附件。
 *
 * 如果底座只支持「文档进 → 文档出」，这个场景会立刻露馅。
 * 结果是它跑通了——这才是「架构可复制」的真凭据。
 *
 * 顺带说清楚「容易」的边界：
 *   容易的部分 —— 工具注册、审批链路、路由挂载、检索接入、前端渲染，
 *                  全部由插件契约承接，底座零改动。
 *   不容易的部分 —— 维度表、权重、阈值、状态机、判定话术，
 *                  这些是行业知识，必须重新写（见 score-order.js 的 RUBRIC）。
 *
 * 换句话说：**机制复用，规则重来。**
 */
const { tool } = require('ai')
const { z } = require('zod')
const { getEntities, getReferences } = require('../../rag-vector')
const { assessOrder, DEFAULT_LIMITS, freeApprovalLimit } = require('./score-order')
const {
  ORDER_STATUS,
  RISK_LEVELS,
  listOrders,
  upsertOrder,
  updateOrderStatus,
  recordAssessment
} = require('./orders-store')

/**
 * @param {{userId: string, sessionId: string}} ctx 底座注入的上下文
 */
function serverTools(ctx) {
  const { userId } = ctx

  return {
    listOrders: tool({
      description: `列出知识库里已经上传的订单，含 orderId、金额、客户等级、当前状态、最近一次风险得分。
            用户问"有哪些订单""这单审过了吗""还有哪些没风控"时必须调用；
            需要评估某张订单但不知道 orderId 时，也要先调用它拿 id，不要猜。`,
      inputSchema: z.object({
        status: z.enum(ORDER_STATUS).optional().describe('只看某个状态的订单，不传则返回全部'),
        riskLevel: z.enum(RISK_LEVELS).optional().describe('只看某个风险等级的订单，不传则返回全部')
      }),
      async execute({ status, riskLevel }) {
        const [orders, records] = await Promise.all([
          getEntities(userId),
          listOrders({ userId })
        ])
        const byId = new Map(records.map(item => [item.orderId, item]))
        let list = orders.map(order => {
          const record = byId.get(order.key)
          return {
            orderId: order.key,
            name: record?.name || String(order.fileName || order.key).replace(/\.[^.]+$/, ''),
            amountCents: record?.amountCents ?? null,
            customerTier: record?.customerTier || '',
            status: record?.status || '待风控',
            lastScore: record?.lastScore ?? null,
            lastVerdict: record?.lastVerdict || '',
            riskLevel: record?.riskLevel || '',
            fileName: order.fileName,
            chunkCount: order.chunkCount
          }
        })
        if (status) list = list.filter(item => item.status === status)
        if (riskLevel) list = list.filter(item => item.riskLevel === riskLevel)
        if (!list.length) {
          return { text: status || riskLevel
            ? `没有符合条件的订单（状态=${status || '不限'}，风险=${riskLevel || '不限'}）`
            : '知识库里还没有订单，请先上传订单并标记 orderId' }
        }
        const lines = list.map((item, i) => {
          const scorePart = item.lastScore == null ? '未评估' : `最近得分 ${item.lastScore}（${item.riskLevel || '未分级'}）`
          const amount = item.amountCents == null ? '金额未填' : `金额 ${(item.amountCents / 100).toFixed(2)} 元`
          return `${i + 1}. orderId=${item.orderId}｜${item.name}｜${amount}｜客户等级=${item.customerTier || '未标注'}｜状态=${item.status}｜${scorePart}｜文件：${item.fileName}（${item.chunkCount} 段）`
        })
        return { text: `订单共 ${list.length} 张：\n${lines.join('\n')}` }
      }
    }),

    listOrderPolicies: tool({
      description: '列出知识库里的订单制度 / 审核规则文档及其 policyId。需要判断某单风险但不知道依据哪份制度时先调用它',
      inputSchema: z.object({}),
      async execute() {
        const policies = await getReferences(userId)
        if (!policies.length) return { text: '知识库里还没有订单制度文档，请先上传并标记 policyId' }
        const lines = policies.map((p, i) => `${i + 1}. policyId=${p.key}｜${p.fileName}（${p.chunkCount} 段）`)
        return { text: `订单制度文档共 ${policies.length} 份：\n${lines.join('\n')}` }
      }
    }),

    // ---- 订单场景②：风险评估，本场景的业务身份所在 ----
    assessOrderRisk: tool({
      description: `评估一张订单的风险，返回五个维度的分项判定、风险等级和订单原文依据。
            用户问"这单能放行吗""有没有风险""金额有没有超标"时必须调用。
            入参必须用真实 id：不知道就先调 listOrders 取 orderId，绝对不要编造。`,
      inputSchema: z.object({
        orderId: z.string().describe('订单标识，必须是 listOrders 返回的 orderId')
      }),
      async execute({ orderId }) {
        const result = await assessOrder({ orderId, userId })
        // 材料缺失是正常分支而不是异常：告诉模型缺什么，它才能引导用户补材料
        if (!result.ok) return { text: result.text, sources: [] }
        // 结论写回订单表——刷新页面后还能看到"这单上次评了多少分"
        await recordAssessment(orderId, {
          score: result.score,
          verdict: result.verdict,
          riskLevel: result.riskLevel
        }, userId)
        return {
          text: result.text,
          score: result.score,
          verdict: result.verdict,
          riskLevel: result.riskLevel
        }
      }
    }),

    // ---- 订单场景③：查免审额度（纯计算，不需要模型）----
    // 这条工具体现了一个重要事实：不是所有业务动作都要过模型。
    // 阈值比较是确定性计算，交给代码更准也更省。
    checkApprovalLimit: tool({
      description: `查询某笔订单金额是否超过免审额度，返回额度、倍数与是否需要升级审批。
            用户问"这单要审批吗""超过多少要二级审批"时调用。`,
      inputSchema: z.object({
        amountCents: z.number().int().describe('订单金额，单位是分（如 100 元传 10000）'),
        customerTier: z.string().optional().describe('客户等级：普通客户 / 重点客户 / 战略客户，不传按普通客户算')
      }),
      async execute({ amountCents, customerTier }) {
        const tier = customerTier || '普通客户'
        const limit = freeApprovalLimit(amountCents, tier, DEFAULT_LIMITS)
        const overHard = amountCents > DEFAULT_LIMITS.hardLimitCents
        const needsReview = overHard || amountCents > limit
        const verdict = overHard
          ? '超过单笔硬上限，必须转风控负责人审批'
          : needsReview
            ? '超过该客户等级的免审额度，需要升级审批'
            : '在免审额度内，可按正常流程放行'
        return {
          text: [
            `订单金额：${(amountCents / 100).toFixed(2)} 元（${amountCents} 分）`,
            `客户等级：${tier}（免审额度系数 ×${DEFAULT_LIMITS.tierMultiplier[tier] || 1}）`,
            `免审额度：${(limit / 100).toFixed(2)} 元`,
            `结论：${verdict}`
          ].join('\n')
        }
      }
    })
  }
}

/**
 * 订单场景的审批工具（改状态有副作用，走审批）。
 * @param {{userId: string}} ctx
 */
function approvalTools(ctx) {
  return {
    updateOrderStatus: tool({
      description: `修改订单的履约状态。可选状态：${ORDER_STATUS.join(' / ')}。
            调用后会暂停并等待用户确认；只有在用户明确要求改状态时才调用，
            风险评估本身不要顺手改状态。`,
      inputSchema: z.object({
        orderId: z.string().describe('订单标识，必须是 listOrders 返回的 orderId'),
        status: z.enum(ORDER_STATUS).describe('目标状态，只能从给定枚举里选'),
        reason: z.string().optional().describe('变更原因，一句话说明，会展示在确认框里')
      })
    })
  }
}

/**
 * 订单场景的审批确认文案。
 * @param {object} input
 * @returns {string}
 */
function approvalMessage(input) {
  return `确认将订单 ${input?.orderId || ''} 的状态改为「${input?.status || ''}」吗？${input?.reason ? `\n原因：${input.reason}` : ''}`
}

/**
 * 订单场景的审批执行。
 * @param {{toolName: string, input: object, userId: string}} args
 * @returns {Promise<{ok: boolean, message: string}>}
 */
async function executeApproval({ toolName, input, userId }) {
  if (toolName !== 'updateOrderStatus') {
    return { ok: false, message: `不支持的审批操作：${toolName}` }
  }
  const orderId = String(input?.orderId || '').trim()
  const result = await updateOrderStatus(orderId, input?.status, userId)
  if (!result.ok) {
    return { ok: false, message: `状态修改失败：${result.error}` }
  }
  if (result.unchanged) {
    return { ok: true, message: `订单「${orderId}」的状态已经是「${result.record.status}」，未做修改` }
  }
  return {
    ok: true,
    message: `已将订单「${orderId}」的状态从「${result.from}」改为「${result.record.status}」`
  }
}

/**
 * 订单场景的入库钩子：订单入库即登记。
 *
 * 这一步是订单场景与前两个场景的本质差异所在：
 * 订单的主体是结构化数据（金额、客户等级），文档只是附件。
 * 所以登记时要把这些结构化字段一起存下来，不能只记 id。
 *
 * @param {{docType: string, fileName: string, biz: object, userId: string}} ctx
 */
async function onDocumentIngested({ docType, fileName, biz, userId }) {
  if (docType !== 'order') return
  await upsertOrder({
    orderId: biz.orderId,
    // 金额有两种来源：表单直接填（元），或从文档里解析出来的字符串（分）。
    // 这里统一成"分"的整数，避免浮点误差。
    amountCents: normalizeAmount(biz.amountCents ?? biz.amountYuan),
    customerTier: biz.customerTier || '',
    fileName,
    userId
  })
}

/**
 * 金额归一：统一成"分"的整数。
 * 兼容两种输入：已经是分的整数（元 × 100），或带小数点的元。
 * @param {number|string|undefined} value
 * @returns {number|null}
 */
function normalizeAmount(value) {
  if (value === undefined || value === null || value === '') return null
  const num = Number(value)
  if (!Number.isFinite(num)) return null
  // 带小数点的按元处理（乘 100），整数按分处理
  return Number.isInteger(num) ? num : Math.round(num * 100)
}

/**
 * 订单场景的结构化数据接口。
 * @param {{userId?: string}} ctx 注册期上下文（为空，见下方说明）
 *
 * ★ userId 必须在【每个请求里】从 req.user 取，不能在注册时从 ctx 捕获。
 * 路由只在进程启动时注册一次，那时没有登录用户，ctx.userId 恒为空串；
 * 存储层把 !userId 视为"不过滤"，会让任意登录用户看到所有人的订单。
 */
function routes(ctx) {
  return [
    {
      path: '/api/orders',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const [orders, records] = await Promise.all([
            getEntities(userId),
            listOrders({ userId })
          ])
          const byId = new Map(records.map(item => [item.orderId, item]))
          let data = orders.map(order => {
            const record = byId.get(order.key)
            return {
              orderId: order.key,
              name: record?.name || String(order.fileName || order.key).replace(/\.[^.]+$/, ''),
              amountCents: record?.amountCents ?? null,
              customerTier: record?.customerTier || '',
              status: record?.status || '待风控',
              lastScore: record?.lastScore ?? null,
              lastVerdict: record?.lastVerdict || '',
              riskLevel: record?.riskLevel || '',
              fileName: order.fileName,
              chunkCount: order.chunkCount,
              updatedAt: record?.updatedAt || order.createdAt
            }
          })
          const { status, riskLevel } = req.query
          if (status) data = data.filter(item => item.status === status)
          if (riskLevel) data = data.filter(item => item.riskLevel === riskLevel)
          res.json({ ok: true, data, statuses: ORDER_STATUS, riskLevels: RISK_LEVELS })
        } catch (err) {
          console.error('获取订单列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    },
    {
      path: '/api/order-policies',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const policies = await getReferences(userId)
          res.json({ ok: true, data: policies.map(p => ({ policyId: p.key, fileName: p.fileName, chunkCount: p.chunkCount })) })
        } catch (err) {
          console.error('获取订单制度列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    }
  ]
}

module.exports = {
  id: 'order',
  label: '订单风险审查',
  serverTools,
  approvalTools,
  approvalMessage,
  executeApproval,
  onDocumentIngested,
  routes
}
