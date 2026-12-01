/**
 * 招聘场景工具插件。
 *
 * ===== 这个文件存在的意义 =====
 *
 * 改造前，listCandidates / listJobs / scoreResumeAgainstJD 三个业务工具
 * 直接写在 index.js 的 createTools 里，招聘的概念（候选人、岗位、简历）
 * 和平台底座（多租户、计费、检索）混在同一个函数里。
 * 结果是：想加第二个场景，就必须去改 index.js —— 那是全项目最大的文件，改它风险极高。
 *
 * 抽成插件后，index.js 只负责「通用工具 + 加载场景插件」，业务场景各自独立成文件。
 * 新增场景 = 新增一个插件文件 + 在 scenario-registry.js 注册，index.js 一行不动。
 *
 * ===== 插件契约 =====
 *
 * 每个插件导出：
 *   id：场景 id，必须与 scenario-registry.js 里的场景定义对应
 *   serverTools(ctx)：返回该场景的服务端工具（带 execute，模型调完立刻拿到结果）
 *   approvalTools(ctx)：返回该场景的审批工具（无 execute，转 interrupt，用户确认后才执行）
 *   approvalMessage(input)：该场景审批确认框里显示的文案
 *
 * ctx 是底座传给插件的上下文，只包含该场景真正需要的东西——
 * 按需注入比给整个 req/res 更干净，也避免插件反向依赖底座内部实现。
 */

const { tool } = require('ai')
const { z } = require('zod')
const { getCandidates, getJobs } = require('../rag-vector')
const { scoreResumeAgainstJD } = require('../score-resume')
const { parsePageQuery, pageMeta } = require('../pagination')
const {
  CANDIDATE_STATUS,
  listCandidates: listCandidateRecords,
  recordScore,
  upsertCandidate,
  updateCandidateStatus
} = require('../candidates-store')

/**
 * @param {{userId: string, sessionId: string}} ctx 底座注入的上下文
 */
function serverTools(ctx) {
  const { userId } = ctx

  return {
    listCandidates: tool({
      description: `列出知识库里已经有简历的候选人，含 candidateId、应聘岗位、当前状态和最近一次评分。
            用户问"有哪些候选人""这个岗位有几个人""谁还没面试"时必须调用；
            需要给某人评分但不知道 candidateId 时，也要先调用它拿 id，不要猜。`,
      inputSchema: z.object({
        // 状态白名单来自 candidates-store，和写库校验共用一份，避免两处枚举漂移
        status: z.enum(CANDIDATE_STATUS).optional().describe('只看某个状态的候选人，不传则返回全部')
      }),
      async execute({ status }) {
        // 两路数据合并：向量库决定"谁有简历"，JSON 表决定"状态和分数"
        // 两路都按 userId 圈定：只列"自己的 + 鉴权前的无主旧数据"
        const [resumes, records] = await Promise.all([
          getCandidates(userId),
          listCandidateRecords({ userId })
        ])
        const byId = new Map(records.map(item => [item.candidateId, item]))
        let list = resumes.map(resume => {
          const record = byId.get(resume.key)
          return {
            candidateId: resume.key,
            // 展示名优先用登记名，没登记过就退回文件名（去掉后缀）
            name: record?.name || String(resume.fileName || resume.key).replace(/\.[^.]+$/, ''),
            jobId: record?.jobId || resume.jobId || '',
            // "待登记"不是合法业务状态，只是提示"这条记录还没走过上传接口"
            status: record?.status || '待登记',
            lastScore: record?.lastScore ?? null,
            lastVerdict: record?.lastVerdict || '',
            fileName: resume.fileName,
            chunkCount: resume.chunkCount
          }
        })
        if (status) list = list.filter(item => item.status === status)
        if (!list.length) {
          return { text: status ? `没有状态为「${status}」的候选人` : '知识库里还没有候选人简历，请先上传简历并标记 candidateId' }
        }
        const lines = list.map((item, i) => {
          const scorePart = item.lastScore == null ? '未评分' : `最近评分 ${item.lastScore}（${item.lastVerdict}）`
          return `${i + 1}. candidateId=${item.candidateId}｜${item.name}｜岗位=${item.jobId || '未指定'}｜状态=${item.status}｜${scorePart}｜简历：${item.fileName}（${item.chunkCount} 段）`
        })
        return { text: `候选人共 ${list.length} 人：\n${lines.join('\n')}` }
      }
    }),

    listJobs: tool({
      description: '列出知识库里的岗位 JD 及其 jobId。需要按岗位评估候选人但不知道 jobId 时先调用它',
      inputSchema: z.object({}),
      async execute() {
        const jobs = await getJobs(userId)
        if (!jobs.length) return { text: '知识库里还没有岗位 JD，请先上传 JD 并标记 jobId' }
        const lines = jobs.map((job, i) => `${i + 1}. jobId=${job.key}｜${job.fileName}（${job.chunkCount} 段）`)
        return { text: `岗位 JD 共 ${jobs.length} 个：\n${lines.join('\n')}` }
      }
    }),

    // ---- 招聘场景②：匹配度评估，本项目的业务身份所在 ----
    // 注意这里只负责"接线"：检索、判定、加总、证据核查全在 score-resume.js。
    // 拆开的好处是那个文件能脱离 HTTP 与 AG-UI 单独跑评测。
    scoreResumeAgainstJD: tool({
      description: `评估某位候选人对某个岗位的匹配度，返回四个维度的分项得分、硬性门槛结论和简历原文依据。
            用户问"某人和这个岗位匹配吗""能不能约面试""简历符合要求吗"时必须调用。
            入参必须用真实 id：不知道就先调 listCandidates 取 candidateId、listJobs 取 jobId，绝对不要编造。`,
      inputSchema: z.object({
        candidateId: z.string().describe('候选人标识，必须是 listCandidates 返回的 candidateId'),
        jobId: z.string().describe('岗位标识，必须是 listJobs 返回的 jobId')
      }),
      async execute({ candidateId, jobId }) {
        const result = await scoreResumeAgainstJD({ candidateId, jobId, userId })
        // 材料缺失是正常分支而不是异常：告诉模型缺什么，它才能引导用户补材料
        if (!result.ok) return { text: result.text, sources: [] }
        // 结论写回候选人表——刷新页面后列表里还能看到"这个人上次评了多少分"
        await recordScore(candidateId, { score: result.score, verdict: result.verdict, jobId }, userId)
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
 * 招聘场景的审批工具（改状态有副作用且要通知别人，走审批）。
 * @param {{userId: string}} ctx
 */
function approvalTools(ctx) {
  return {
    updateCandidateStatus: tool({
      // 改状态有副作用且要通知别人（约面、淘汰），所以和一键删除一样走审批。
      // 描述里写清"只在用户明确要求改状态时调用"，避免模型在评分之后自作主张把状态推成"待面试"。
      description: `修改候选人的招聘状态。可选状态：${CANDIDATE_STATUS.join(' / ')}。
            调用后会暂停并等待用户确认；只有在用户明确要求变更某人状态时才调用，评分本身不要顺手改状态。`,
      inputSchema: z.object({
        candidateId: z.string().describe('候选人标识，必须是 listCandidates 返回的 candidateId'),
        status: z.enum(CANDIDATE_STATUS).describe('目标状态，只能从给定枚举里选'),
        reason: z.string().optional().describe('变更原因，一句话说明，会展示在确认框里')
      })
    })
  }
}

/**
 * 招聘场景的审批确认文案。
 * @param {object} input 工具入参
 * @returns {string}
 */
function approvalMessage(input) {
  return `确认将候选人 ${input?.candidateId || ''} 的状态改为「${input?.status || ''}」吗？${input?.reason ? `\n原因：${input.reason}` : ''}`
}

/**
 * 招聘场景的审批执行。
 * 真正的写库动作在 candidates-store.js，这里只负责把结果翻译成一句人话。
 * userId 必须透传：审批链路也不能改到别人名下的候选人。
 * @param {{toolName: string, input: object, userId: string}} args
 * @returns {Promise<{ok: boolean, message: string}>}
 */
async function executeApproval({ toolName, input, userId }) {
  if (toolName !== 'updateCandidateStatus') {
    return { ok: false, message: `不支持的审批操作：${toolName}` }
  }
  const candidateId = String(input?.candidateId || '').trim()
  const result = await updateCandidateStatus(candidateId, input?.status, userId)
  if (!result.ok) {
    return { ok: false, message: `状态修改失败：${result.error}` }
  }
  if (result.unchanged) {
    return { ok: true, message: `候选人「${candidateId}」的状态已经是「${result.record.status}」，未做修改` }
  }
  return {
    ok: true,
    message: `已将候选人「${candidateId}」的状态从「${result.from}」改为「${result.record.status}」`
  }
}

/**
 * 招聘场景的入库钩子：简历入库即登记候选人。
 *
 * 为什么放在插件里：底座不该知道"简历"这个概念。
 * 换到合同场景，入库后要登记的是合同，不是候选人——那完全是另一套逻辑。
 *
 * @param {{docType: string, fileName: string, biz: object, userId: string}} ctx
 */
async function onDocumentIngested({ docType, fileName, biz, userId }) {
  if (docType !== 'resume') return
  // listCandidates / updateCandidateStatus 都以这张表为准
  await upsertCandidate({
    candidateId: biz.candidateId,
    fileName,
    jobId: biz.jobId,
    userId
  })
}

/**
 * 招聘场景的结构化数据接口。
 * 与 listCandidates 工具读的是同一份数据，但两个出口的用途不同——
 *   工具 → 拼成一段文案给模型读；这里 → 结构化字段给表格渲染和筛选。
 *
 * 为什么放在插件里而不是底座路由：/api/candidates 返回的字段（candidateId/status/lastScore）
 * 是招聘的业务概念。底座路由一旦写死这些字段名，换场景就得改底座。
 * 插件返回路由处理器，底座只负责挂载和鉴权。
 *
 * @param {{userId?: string}} ctx 注册期上下文（为空，见下方说明）
 * @returns {{path: string, handler: Function}[]} 路由定义数组
 *
 * ★ userId 必须在【每个请求里】从 req.user 取，不能在注册时从 ctx 捕获。
 * 原因：路由在进程启动时只注册一次，那时没有登录用户，ctx.userId 恒为空串；
 * 而存储层把 !userId 视为"不过滤"，结果任意登录用户都能看到所有人的业务数据。
 * 工具链路（serverTools）每请求传入真实 userId，没有这个问题——这里曾两条出口口径不一致。
 */
function routes(ctx) {
  return [
    {
      path: '/api/candidates',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          // 两路都圈定在当前用户的可见范围：自己的 + 鉴权前的无主旧数据
          const [resumes, records] = await Promise.all([
            getCandidates(userId),
            listCandidateRecords({ userId })
          ])
          const byId = new Map(records.map(item => [item.candidateId, item]))
          let data = resumes.map(resume => {
            const record = byId.get(resume.key)
            return {
              candidateId: resume.key,
              name: record?.name || String(resume.fileName || resume.key).replace(/\.[^.]+$/, ''),
              jobId: record?.jobId || resume.jobId || '',
              status: record?.status || '待登记',
              lastScore: record?.lastScore ?? null,
              lastVerdict: record?.lastVerdict || '',
              fileName: resume.fileName,
              chunkCount: resume.chunkCount,
              updatedAt: record?.updatedAt || resume.createdAt
            }
          })
          // 筛选放服务端：前端拿到全量再 filter 也能做，但分页必须在服务端做——
          // 客户端先全量再切片等于分页白做，带宽和内存一点没省。
          // 筛选（jobId/status）与分页（page/pageSize）共用这一处。
          const { jobId, status } = req.query
          if (jobId) data = data.filter(item => item.jobId === jobId)
          if (status) data = data.filter(item => item.status === status)

          // 分页是可选能力：带 ?page= 才分页（{ data, page } 多一层页元信息），
          // 不带 page 时保持旧形状（全量 data），老调用方（eval 脚本 / e2e）零改动。
          // 前端候选人面板从上线第一天就按「服务端筛选 + 服务端分页」接入。
          if (req.query.page !== undefined) {
            const { page, pageSize, offset } = parsePageQuery(req.query, { defaultSize: 10, maxSize: 50 })
            const total = data.length
            // 按 updatedAt 倒序在此前的 sort 已完成；列表是内存数组，切片即 OFFSET 语义。
            // 候选人列表的稳定性天然成立：数组在单进程内存里，两次请求之间若没有写操作顺序必一致。
            return res.json({
              ok: true,
              data: data.slice(offset, offset + pageSize),
              page: pageMeta(total, page, pageSize),
              statuses: CANDIDATE_STATUS
            })
          }
          res.json({ ok: true, data, statuses: CANDIDATE_STATUS })
        } catch (err) {
          console.error('获取候选人列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    },
    {
      // 岗位列表：JD 的 jobId 只有服务端知道，前端做下拉框要它
      path: '/api/jobs',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const jobs = await getJobs(userId)
          res.json({ ok: true, data: jobs.map(job => ({ jobId: job.key, fileName: job.fileName, chunkCount: job.chunkCount })) })
        } catch (err) {
          console.error('获取岗位列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    }
  ]
}

module.exports = {
  id: 'recruitment',
  label: '招聘简历初筛',
  serverTools,
  approvalTools,
  approvalMessage,
  executeApproval,
  onDocumentIngested,
  routes
}
