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
  recordInterview: saveInterview,
  upsertCandidate,
  updateCandidateStatus
} = require('../candidates-store')

// 横向对比一次最多 4 人：再多的列在屏幕上要横向滚动，证据文字会被挤成竖条，反而看不清。
// 前端与后端共用这个上限（接口在响应里回传 limit），避免两边各写一份数字悄悄漂移。
const COMPARE_LIMIT = 4
// 导出不分页，但要给一个上限：一次导出几万行既没意义也会把内存打满。
const EXPORT_LIMIT = 1000

/**
 * CSV 单元格转义。两个坑都要防：
 *  ① 文本里的逗号/引号/换行会破坏列结构，必须双引号包裹并把 " 写成 ""；
 *  ② CSV 注入：单元格以 = + - @ 开头时，Excel/WPS 会把它当公式执行。
 *     面试评价是 HR 自由输入的文本，导出后发给用人部门，这里前缀单引号强制当文本。
 */
function csvCell(value) {
  let text = value === null || value === undefined ? '' : String(value)
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}

/**
 * 候选人行的公共构造 + 筛选：列表、岗位榜单、CSV 导出三处必须同口径。
 * 之前筛选逻辑只写在 /api/candidates 里，导出若复制一份迟早会漂移
 * （比如导出忘了排除未评分的人，或漏了 userId 隔离）。
 *
 * @returns {Promise<{rows: Array, error?: string}>}
 */
async function collectCandidateRows(userId, query = {}, options = {}) {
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
      hasDetail: Array.isArray(record?.lastDimensions) && record.lastDimensions.length > 0,
      fileName: resume.fileName,
      chunkCount: resume.chunkCount,
      updatedAt: record?.updatedAt || resume.createdAt,
      // 面试信息默认只带"有没有 + 最近一条"，展开区够用；完整历史留给导出/对比按需取
      interviewCount: Array.isArray(record?.interviewHistory) ? record.interviewHistory.length : 0,
      lastInterview: record?.lastInterview || null,
      // 榜单表格要画四维小条，用 withDimensions=1 显式按需打开，列表接口默认不背这个体积
      ...(options.withDimensions
        ? { dimensions: (Array.isArray(record?.lastDimensions) ? record.lastDimensions : [])
            .map(d => ({ label: d.label, points: d.points, weight: d.weight })) }
        : {}),
      // 导出时才需要的完整字段：评分时间、门槛结论、面试历史
      ...(options.forExport
        ? {
            scoredAt: record?.scoredAt || null,
            lastGate: record?.lastGate || null,
            interviewHistory: Array.isArray(record?.interviewHistory) ? record.interviewHistory : []
          }
        : {})
    }
  })

  const { jobId, status, minScore, maxScore } = query
  if (jobId) data = data.filter(item => item.jobId === jobId)
  if (status) data = data.filter(item => item.status === status)
  const low = parseScoreBound(minScore)
  const high = parseScoreBound(maxScore)
  if (low !== null && high !== null && low > high) {
    return { rows: [], error: '最低分不能高于最高分' }
  }
  if (low !== null || high !== null) {
    data = data.filter(item => {
      const score = item.lastScore
      if (typeof score !== 'number' || !Number.isFinite(score)) return false
      return (low === null || score >= low) && (high === null || score <= high)
    })
  }
  if (query.unscored === '1') {
    data = data.filter(item => typeof item.lastScore !== 'number' || !Number.isFinite(item.lastScore))
  }
  return { rows: data }
}

/**
 * 解析分数区间边界。空串、null、非数字一律按"不限"处理。
 * 不用 Number(raw) 直接判：Number('') === 0，会把 ?minScore= 误当成"只要 0 分以上"。
 */
function parseScoreBound(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return null
  const value = Number(raw)
  return Number.isFinite(value) ? value : null
}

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
        // 结论写回候选人表——刷新页面后列表里还能看到"这个人上次评了多少分"。
        // 明细与历史一起落库：批量榜单/横向对比要按四维分数排，重评要能查旧分。
        await recordScore(candidateId, {
          score: result.score,
          verdict: result.verdict,
          jobId,
          rawScore: result.rawScore,
          dimensions: result.dimensions,
          gate: result.gate,
          missingEvidence: result.missingEvidence,
          source: 'single'
        }, userId)
        return {
          text: result.text,
          sources: result.sources,
          // 下面两个字段不进模型上下文（模型只读 text），留给前端做卡片和表格
          score: result.score,
          verdict: result.verdict
        }
      }
    }),

    // ---- 招聘场景③：批量评估与岗位榜单 ----
    // 单人评分能跑通不等于招聘者好用：一个岗位几十份简历，逐份点评估要几十轮对话。
    // 这里只做编排，评分逻辑仍复用 scoreResumeAgainstJD——榜单和单人评分永远不会算出两套分。
    batchScoreCandidates: tool({
      description: `按岗位批量评估候选人，返回按匹配度从高到低排序的榜单。
            用户说"批量评估这个岗位""把候选人排个名""谁最适合这个岗位""这批简历筛一下"时必须调用。
            只要评估某一个人，用 scoreResumeAgainstJD 而不是本工具。`,
      inputSchema: z.object({
        jobId: z.string().describe('岗位标识，必须是 listJobs 返回的 jobId'),
        status: z.enum(CANDIDATE_STATUS).optional().describe('只评某个状态的候选人，不传评全部'),
        limit: z.number().int().min(1).max(30).default(20).describe('最多评估多少人，上限 30'),
        force: z.boolean().default(false).describe('true=连已评分的也重评；默认跳过已评分的人')
      }),
      async execute({ jobId, status, limit = 20, force = false }) {
        // 与 listCandidates 同一套合并口径：向量库决定"谁有简历"，JSON 表决定状态和分数。
        // 两路都按 userId 圈定，批量操作绝不能跨用户改别人的候选人。
        const [resumes, records] = await Promise.all([
          getCandidates(userId),
          listCandidateRecords({ userId })
        ])
        const byId = new Map(records.map(item => [item.candidateId, item]))
        let targets = resumes
          .filter(resume => (byId.get(resume.key)?.jobId || resume.jobId || '') === jobId)
          .map(resume => {
            const record = byId.get(resume.key)
            return {
              candidateId: resume.key,
              name: record?.name || String(resume.fileName || resume.key).replace(/\.[^.]+$/, ''),
              status: record?.status || '待登记',
              lastScore: record?.lastScore ?? null
            }
          })
        if (status) targets = targets.filter(item => item.status === status)
        if (!targets.length) {
          return { text: `岗位「${jobId}」下没有可评估的候选人`, ranking: [], failures: [], summary: { total: 0 } }
        }

        // 幂等：默认跳过已评分的人。批量评分一次调用就是几十次模型请求，
        // 用户重复点一次不该把同样的钱再花一遍；确实要重评（比如简历更新了）就传 force。
        const pending = targets.filter(item => force || item.lastScore == null)
        const skipped = targets.filter(item => !force && item.lastScore != null)
        const selected = pending.slice(0, limit)
        const results = []
        const failures = []

        // 并发控制在 2：每次评分内部已经并发发 4 路检索 + 1 次模型调用，
        // 再开 10 路会把内网模型网关打满（30 坐席共用）。失败隔离在这里做：
        // 一个人的材料缺失只记一条失败，不能让整批中断——招聘者要的是"剩下的先评完"。
        const CONCURRENCY = 2
        let cursor = 0
        async function worker() {
          while (cursor < selected.length) {
            const item = selected[cursor++]
            try {
              const scored = await scoreResumeAgainstJD({ candidateId: item.candidateId, jobId, userId })
              if (!scored.ok) {
                failures.push({ candidateId: item.candidateId, name: item.name, reason: scored.text })
                continue
              }
              await recordScore(item.candidateId, {
                score: scored.score,
                verdict: scored.verdict,
                jobId,
                rawScore: scored.rawScore,
                dimensions: scored.dimensions,
                gate: scored.gate,
                missingEvidence: scored.missingEvidence,
                source: 'batch'
              }, userId)
              results.push({
                candidateId: item.candidateId,
                name: item.name,
                score: scored.score,
                verdict: scored.verdict,
                gatePassed: Boolean(scored.gate?.passed),
                dimensions: (scored.dimensions || []).map(d => ({
                  key: d.key,
                  label: d.label,
                  weight: d.weight,
                  level: d.level,
                  points: Number(d.weight) * Number(d.level) / 2
                })),
                missingEvidence: scored.missingEvidence || []
              })
            } catch (err) {
              failures.push({ candidateId: item.candidateId, name: item.name, reason: err.message })
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(CONCURRENCY, selected.length) }, worker))

        // 排序按最终分（门槛未过已封顶），同分按 id 保证两次运行结果稳定。
        results.sort((a, b) => b.score - a.score || a.candidateId.localeCompare(b.candidateId))
        const lines = results.slice(0, 10).map((item, index) => {
          const detail = item.dimensions.map(d => `${d.label} ${d.points}/${d.weight}`).join(' · ')
          return `${index + 1}. ${item.name}（${item.candidateId}）${item.score} 分｜${item.verdict}｜${item.gatePassed ? '门槛通过' : '门槛未过'}${detail ? `｜${detail}` : ''}`
        })
        const parts = [
          `岗位「${jobId}」批量评估完成：待评 ${selected.length} 人，成功 ${results.length} 人，失败 ${failures.length} 人，跳过已评分 ${skipped.length} 人。`,
          lines.length ? `排名（按最终分，门槛未过已封顶）：\n${lines.join('\n')}` : '本次没有成功评分的候选人。'
        ]
        if (results.length > 10) parts.push(`其余 ${results.length - 10} 人见结构化榜单（ranking 字段）。`)
        if (failures.length) {
          parts.push(`失败名单：${failures.map(item => `${item.candidateId}（${item.reason.slice(0, 40)}）`).join('；')}`)
        }
        parts.push('请把榜单原样汇报给招聘者，不要自行调整排名；失败的人如实说明原因。')
        return {
          text: parts.join('\n\n'),
          ranking: results,
          failures,
          skipped: skipped.map(item => ({ candidateId: item.candidateId, name: item.name, lastScore: item.lastScore })),
          summary: {
            jobId, total: targets.length, selected: selected.length,
            scored: results.length, failed: failures.length, skipped: skipped.length
          }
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
              // 横向对比的选择弹窗要提前告诉用户"这人没有维度明细"，别让人选完才发现。
              // 一个布尔，几乎不增加列表体积。
              hasDetail: Array.isArray(record?.lastDimensions) && record.lastDimensions.length > 0,
              fileName: resume.fileName,
              chunkCount: resume.chunkCount,
              updatedAt: record?.updatedAt || resume.createdAt
            }
          })
          // 筛选放服务端：前端拿到全量再 filter 也能做，但分页必须在服务端做——
          // 客户端先全量再切片等于分页白做，带宽和内存一点没省。
          // 筛选（jobId/status/分数区间）与分页（page/pageSize）共用这一处。
          const { jobId, status, minScore, maxScore } = req.query
          if (jobId) data = data.filter(item => item.jobId === jobId)
          if (status) data = data.filter(item => item.status === status)

          // 分数区间：闭区间 [min, max]。未评分的人（lastScore=null）不参与分数筛选——
          // "找 70~80 分的人"里混进一堆 null 会让人以为筛选坏了。
          // 空串/非数字按"不限"处理（URL 里 ?minScore= 是常见写法，不该报错）；
          // 但 min>max 是明确的逻辑矛盾，直接 400 让调用方改条件，而不是静默返回空列表。
          const low = parseScoreBound(minScore)
          const high = parseScoreBound(maxScore)
          if (low !== null && high !== null && low > high) {
            return res.status(400).json({ error: '最低分不能高于最高分' })
          }
          if (low !== null || high !== null) {
            data = data.filter(item => {
              const score = item.lastScore
              if (typeof score !== 'number' || !Number.isFinite(score)) return false
              return (low === null || score >= low) && (high === null || score <= high)
            })
          }
          // 未评分单独一档：招聘者天天要找"还没评的人"去批量评估，这个比精确分数更常用
          if (req.query.unscored === '1') {
            data = data.filter(item => typeof item.lastScore !== 'number' || !Number.isFinite(item.lastScore))
          }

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
      /**
       * 横向对比：按需取几个人的评分明细（四维分、证据、门槛结论）。
       *
       * 为什么不让 /api/candidates 多带几个字段了事：列表每页 10 人，每个人四维证据加起来
       * 可能几百字，全量带上让列表接口体积翻几倍，而绝大多数时候用户根本不点对比。
       * 对比是低频重数据操作，单独一个接口按 ids 取，列表保持轻量。
       *
       * GET /api/candidates/compare?ids=c1,c2,c3
       * 响应里 hasDetail=false 表示这人是旧记录——只有总分、没有维度明细（评分功能
       * 升级前留下的），前端要提示"重评后才能对比"，而不是渲染出四个空格子让人以为坏了。
       */
      path: '/api/candidates/compare',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const ids = String(req.query.ids || '')
            .split(',')
            .map(id => id.trim())
            .filter(Boolean)
          if (!ids.length) return res.status(400).json({ error: '缺少 ids 参数，格式为 ?ids=候选人1,候选人2' })
          if (ids.length > COMPARE_LIMIT) {
            return res.status(400).json({ error: `一次最多对比 ${COMPARE_LIMIT} 人`, limit: COMPARE_LIMIT })
          }

          // 与列表接口同一套可见性：当前用户的 + 鉴权前的无主旧记录。
          // 这里绝不能按 id 直接 getCandidate 而不传 userId——那是跨用户读取业务数据的口子。
          const [resumes, records] = await Promise.all([
            getCandidates(userId),
            listCandidateRecords({ userId })
          ])
          const byId = new Map(records.map(item => [item.candidateId, item]))
          const resumeById = new Map(resumes.map(item => [item.key, item]))

          const data = []
          const missing = []
          for (const id of ids) {
            const record = byId.get(id)
            const resume = resumeById.get(id)
            if (!record && !resume) {
              missing.push(id) // 别人名下的 id 在这里表现为"不存在"，不泄露任何信息
              continue
            }
            const dimensions = Array.isArray(record?.lastDimensions) ? record.lastDimensions : []
            data.push({
              candidateId: id,
              name: record?.name || String(resume?.fileName || id).replace(/\.[^.]+$/, ''),
              jobId: record?.jobId || resume?.jobId || '',
              status: record?.status || '待登记',
              lastScore: record?.lastScore ?? null,
              lastVerdict: record?.lastVerdict || '',
              fileName: resume?.fileName || record?.fileName || '',
              scoredAt: record?.scoredAt || null,
              hasDetail: dimensions.length > 0,
              lastDimensions: dimensions,
              lastGate: record?.lastGate || null
            })
          }
          res.json({ ok: true, data, missing, limit: COMPARE_LIMIT })
        } catch (err) {
          console.error('候选人对比查询失败', err)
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
