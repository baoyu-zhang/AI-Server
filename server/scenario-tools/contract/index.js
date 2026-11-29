/**
 * 合同条款审查场景工具插件。
 *
 * ===== 这是「架构可复制」最硬的证据 =====
 *
 * 本文件与 scenario-tools/recruitment.js 结构完全对称，但业务完全不同：
 *   - 业务字段：contractId / clauseId（不是 candidateId / jobId）
 *   - 工具名：listContracts / listStandards / reviewContractAgainstStandard
 *   - 业务维度：付款/违约/期限/知识产权/争议解决（不是技能/经验/复杂度/领域）
 *   - 数据表：contracts-store.json（不是 candidates-store.json）
 *
 * 而底座（index.js / rag-vector.js / scenario-registry.js）一行都没改——
 * 底座只认「场景注册表里的字段名」和「插件提供的工具」，不知道业务细节。
 *
 * 如果以后要加第三个场景（比如法务文书审查），照抄本文件的骨架即可，
 * index.js 不需要再动。
 */

const { tool } = require('ai')
const { z } = require('zod')
const { getEntities, getReferences } = require('../../rag-vector')
const { scoreContractAgainstStandard } = require('./score-contract')
const {
  CONTRACT_STATUS,
  listContracts: listContractRecords,
  recordReview,
  updateContractStatus
} = require('./contracts-store')

/**
 * @param {{userId: string, sessionId: string}} ctx 底座注入的上下文
 */
function serverTools(ctx) {
  const { userId } = ctx

  return {
    listContracts: tool({
      description: `列出知识库里已经上传的待审合同，含 contractId、合同名称、当前状态和最近一次审查得分。
            用户问"有哪些合同""这份合同审过了吗""还有哪些没审"时必须调用；
            需要审查某份合同但不知道 contractId 时，也要先调用它拿 id，不要猜。`,
      inputSchema: z.object({
        status: z.enum(CONTRACT_STATUS).optional().describe('只看某个状态的合同，不传则返回全部')
      }),
      async execute({ status }) {
        // 两路数据合并：向量库决定"有哪些合同"，JSON 表决定"状态和得分"
        // 两路都按 userId 圈定：只列"自己的 + 鉴权前的无主旧数据"
        const [contracts, records] = await Promise.all([
          getEntities(userId),
          listContractRecords({ userId })
        ])
        const byId = new Map(records.map(item => [item.contractId, item]))
        let list = contracts.map(contract => {
          const record = byId.get(contract.key)
          return {
            contractId: contract.key,
            name: record?.name || String(contract.fileName || contract.key).replace(/\.[^.]+$/, ''),
            status: record?.status || '待审查',
            lastScore: record?.lastScore ?? null,
            lastVerdict: record?.lastVerdict || '',
            fileName: contract.fileName,
            chunkCount: contract.chunkCount
          }
        })
        if (status) list = list.filter(item => item.status === status)
        if (!list.length) {
          return { text: status ? `没有状态为「${status}」的合同` : '知识库里还没有合同，请先上传合同并标记 contractId' }
        }
        const lines = list.map((item, i) => {
          const scorePart = item.lastScore == null ? '未审查' : `最近得分 ${item.lastScore}（${item.lastVerdict}）`
          return `${i + 1}. contractId=${item.contractId}｜${item.name}｜状态=${item.status}｜${scorePart}｜文件：${item.fileName}（${item.chunkCount} 段）`
        })
        return { text: `合同共 ${list.length} 份：\n${lines.join('\n')}` }
      }
    }),

    listStandards: tool({
      description: '列出知识库里的公司标准模板及其 clauseId。需要审查合同但不知道用哪份标准模板时先调用它',
      inputSchema: z.object({}),
      async execute() {
        const standards = await getReferences(userId)
        if (!standards.length) return { text: '知识库里还没有公司标准模板，请先上传标准模板并标记 clauseId' }
        const lines = standards.map((s, i) => `${i + 1}. clauseId=${s.key}｜${s.fileName}（${s.chunkCount} 段）`)
        return { text: `公司标准模板共 ${standards.length} 份：\n${lines.join('\n')}` }
      }
    }),

    // ---- 合同场景②：条款比对，本场景的业务身份所在 ----
    // 注意这里只负责"接线"：检索、判定、加总、证据核查全在 score-contract.js。
    // 拆开的好处是那个文件能脱离 HTTP 与 AG-UI 单独跑评测。
    reviewContractAgainstStandard: tool({
      description: `审查一份合同与公司标准模板的条款差异，返回五个维度的风险档位、合规得分和合同原文依据。
            用户问"这份合同有没有风险""和我们的标准差在哪""能签吗"时必须调用。
            入参必须用真实 id：不知道就先调 listContracts 取 contractId、listStandards 取 clauseId，绝对不要编造。`,
      inputSchema: z.object({
        contractId: z.string().describe('合同标识，必须是 listContracts 返回的 contractId'),
        standardId: z.string().describe('标准模板标识，必须是 listStandards 返回的 clauseId')
      }),
      async execute({ contractId, standardId }) {
        const result = await scoreContractAgainstStandard({ contractId, standardId, userId })
        // 材料缺失是正常分支而不是异常：告诉模型缺什么，它才能引导用户补材料
        if (!result.ok) return { text: result.text, sources: [] }
        // 结论写回合同表——刷新页面后列表里还能看到"这份合同上次审了多少分"
        await recordReview(contractId, { score: result.score, verdict: result.verdict }, userId)
        return {
          text: result.text,
          sources: result.sources,
          // 下面两个字段不进模型上下文（模型只读 text），留给前端做卡片和表格
          score: result.score,
          verdict: result.verdict
        }
      }
    })
  }
}

/**
 * 合同场景的审批工具（改审查状态有副作用，走审批）。
 * @param {{userId: string}} ctx
 */
function approvalTools(ctx) {
  return {
    updateContractStatus: tool({
      description: `修改合同的审查状态。可选状态：${CONTRACT_STATUS.join(' / ')}。
            调用后会暂停并等待用户确认；只有在用户明确要求变更状态时才调用，审查本身不要顺手改状态。`,
      inputSchema: z.object({
        contractId: z.string().describe('合同标识，必须是 listContracts 返回的 contractId'),
        status: z.enum(CONTRACT_STATUS).describe('目标状态，只能从给定枚举里选'),
        reason: z.string().optional().describe('变更原因，一句话说明，会展示在确认框里')
      })
    })
  }
}

/**
 * 合同场景的审批确认文案。
 * @param {object} input 工具入参
 * @returns {string}
 */
function approvalMessage(input) {
  return `确认将合同 ${input?.contractId || ''} 的状态改为「${input?.status || ''}」吗？${input?.reason ? `\n原因：${input.reason}` : ''}`
}

/**
 * 合同场景的审批执行。
 * @param {{toolName: string, input: object, userId: string}} args
 * @returns {Promise<{ok: boolean, message: string}>}
 */
async function executeApproval({ toolName, input, userId }) {
  if (toolName !== 'updateContractStatus') {
    return { ok: false, message: `不支持的审批操作：${toolName}` }
  }
  const contractId = String(input?.contractId || '').trim()
  const result = await updateContractStatus(contractId, input?.status, userId)
  if (!result.ok) {
    return { ok: false, message: `状态修改失败：${result.error}` }
  }
  if (result.unchanged) {
    return { ok: true, message: `合同「${contractId}」的状态已经是「${result.record.status}」，未做修改` }
  }
  return {
    ok: true,
    message: `已将合同「${contractId}」的状态从「${result.from}」改为「${result.record.status}」`
  }
}

/**
 * 合同场景的入库钩子：合同入库即登记。
 *
 * 与招聘场景对称——但登记的是合同，不是候选人。
 * 这正是插件化的意义：同一个"入库即登记"的模式，各自实现各自的业务登记。
 *
 * @param {{docType: string, fileName: string, biz: object, userId: string}} ctx
 */
async function onDocumentIngested({ docType, fileName, biz, userId }) {
  if (docType !== 'contract') return
  const { upsertContract } = require('./contracts-store')
  await upsertContract({
    contractId: biz.contractId,
    fileName,
    userId
  })
}

/**
 * 合同场景的结构化数据接口。
 *
 * 与招聘场景的 /api/candidates、/api/jobs 对称，但路径和字段完全不同——
 * 证明前端数据接口也是可插拔的。
 *
 * @param {{userId?: string}} ctx 注册期上下文（为空，见下方说明）
 * @returns {{path: string, handler: Function}[]}
 *
 * ★ userId 必须在【每个请求里】从 req.user 取，不能在注册时从 ctx 捕获。
 * 路由只在进程启动时注册一次，那时 ctx.userId 恒为空串；存储层把 !userId
 * 视为"不过滤"，导致任意登录用户能看到所有人的合同数据。
 */
function routes(ctx) {
  return [
    {
      path: '/api/contracts',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const [contracts, records] = await Promise.all([
            getEntities(userId),
            listContractRecords({ userId })
          ])
          const byId = new Map(records.map(item => [item.contractId, item]))
          let data = contracts.map(contract => {
            const record = byId.get(contract.key)
            return {
              contractId: contract.key,
              name: record?.name || String(contract.fileName || contract.key).replace(/\.[^.]+$/, ''),
              status: record?.status || '待审查',
              lastScore: record?.lastScore ?? null,
              lastVerdict: record?.lastVerdict || '',
              fileName: contract.fileName,
              chunkCount: contract.chunkCount,
              updatedAt: record?.updatedAt || contract.createdAt
            }
          })
          const { status } = req.query
          if (status) data = data.filter(item => item.status === status)
          res.json({ ok: true, data, statuses: CONTRACT_STATUS })
        } catch (err) {
          console.error('获取合同列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    },
    {
      path: '/api/standards',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const standards = await getReferences(userId)
          res.json({ ok: true, data: standards.map(s => ({ clauseId: s.key, fileName: s.fileName, chunkCount: s.chunkCount })) })
        } catch (err) {
          console.error('获取标准模板列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    }
  ]
}

module.exports = {
  id: 'contract',
  label: '合同条款审查',
  serverTools,
  approvalTools,
  approvalMessage,
  executeApproval,
  onDocumentIngested,
  routes
}
