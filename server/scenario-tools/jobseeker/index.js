/**
 * jobseeker 场景插件 —— 应聘者视角的简历与面试助手
 *
 * ===== 与招聘场景的关系 =====
 * 底座、文档解析、RAG、鉴权、限流、审计、备份全部复用；这里只换"业务问法"：
 *   招聘场景：这份简历配不配这个岗？→ 打分、审批状态
 *   求职场景：我这份简历怎么讲得更准？这个岗会怎么问我？我答得怎么样？
 * 切换只需 .env 里 SCENARIO=jobseeker，不改底座一行。
 *
 * ===== 工具命名 =====
 * 全部带 my / jobseeker 语义，避免与通用工具或招聘场景工具同名——
 * 底座的规则是"同名以通用工具为准"，重名会让业务工具被静默顶掉。
 *
 * ===== 写操作的边界 =====
 * 这里没有任何审批工具：诊断/改写/出题/练习都只写自己的 JSON 记录，
 * 不覆盖原简历、不改别人数据、不发外部通知，不需要 interrupt 确认。
 * 真正有副作用的"采用草稿"必须由用户自己手动完成——AI 不替他改履历。
 */
const { tool } = require('ai')
const { z } = require('zod')
const { getCandidates, getJobs } = require('../../rag-vector')
const coach = require('./resume-coach')
const store = require('./jobseeker-store')

function serverTools(ctx) {
  const { userId } = ctx

  return {
    listMyResumes: tool({
      description: `列出我上传过的简历及其标识。要诊断、改写简历但不知道 candidateId 时先调它，不要猜标识。`,
      inputSchema: z.object({}),
      async execute() {
        const resumes = await getCandidates(userId)
        if (!resumes.length) return { text: '还没有简历。先在「文档」页上传简历，并在业务标识里填写简历标识' }
        const lines = resumes.map((item, i) =>
          `${i + 1}. 简历标识=${item.key}｜文件=${item.fileName}｜${item.chunkCount} 段`)
        return { text: `我的简历共 ${resumes.length} 份：\n${lines.join('\n')}` }
      }
    }),

    listTargetJobs: tool({
      description: '列出我上传过的岗位 JD 及 jobId。生成面试题或按 JD 改写前，不知道 jobId 就先调它',
      inputSchema: z.object({}),
      async execute() {
        const jobs = await getJobs(userId)
        if (!jobs.length) return { text: '还没有岗位 JD。先在「文档」页上传 JD 并填写岗位标识' }
        const lines = jobs.map((item, i) => `${i + 1}. jobId=${item.key}｜文件=${item.fileName}｜${item.chunkCount} 段`)
        return { text: `目标岗位共 ${jobs.length} 个：\n${lines.join('\n')}` }
      }
    }),

    diagnoseResume: tool({
      description: `诊断简历里"有结论没证据"的表述，指出该补什么事实。用户说"帮我看看简历哪里要改"时调用。
            只诊断不代写，不替用户添加任何经历。入参必须是 listMyResumes 返回的真实标识。`,
      inputSchema: z.object({
        candidateId: z.string().describe('简历标识，必须来自 listMyResumes'),
        jobId: z.string().optional().describe('目标岗位标识，可选；给了就顺带判断相关性')
      }),
      async execute({ candidateId, jobId }) {
        const result = await coach.diagnose({ candidateId, jobId, userId })
        return { text: result.text, sources: result.sources || [], diagnosisId: result.diagnosisId || '' }
      }
    }),

    rewriteResumeForJD: tool({
      description: `按 JD 生成简历改写草稿（只给对照建议，不覆盖原简历）。用户说"帮我按这个岗位改简历"时调用。
            程序会拦下原文没依据的数字和引文；采用前仍需本人核对事实。`,
      inputSchema: z.object({
        candidateId: z.string().describe('简历标识，必须来自 listMyResumes'),
        jobId: z.string().optional().describe('目标岗位标识，可选'),
        focus: z.string().optional().describe('本次改写重点，例如"项目经历里的技术栈"')
      }),
      async execute({ candidateId, jobId, focus }) {
        const result = await coach.rewriteResumeForJD({ candidateId, jobId, focus, userId })
        return { text: result.text, sources: result.sources || [], draftId: result.draftId || '' }
      }
    }),

    generateInterviewQuestions: tool({
      description: `根据 JD 和我的简历生成面试题（含考点和出题依据）。用户说"按这个岗位给我出几道题""猜面试官会问什么"时调用。
            必须提供 jobId；不知道就先调 listTargetJobs。`,
      inputSchema: z.object({
        candidateId: z.string().describe('简历标识，必须来自 listMyResumes'),
        jobId: z.string().describe('岗位标识，必须来自 listTargetJobs'),
        count: z.number().optional().describe('题目数量，1~20，默认 10'),
        focus: z.string().optional().describe('想重点练的方向，例如"Node 事件循环"')
      }),
      async execute({ candidateId, jobId, count, focus }) {
        const result = await coach.generateInterviewQuestions({ candidateId, jobId, count, focus, userId })
        return { text: result.text, sources: result.sources || [], questionSetId: result.questionSetId || '' }
      }
    }),

    evaluateAnswer: tool({
      description: `对我的答题给反馈：按考点覆盖度打分，并核对答案里的说法有没有简历原文支撑。
            用户答完一道题后调用；需要题目集编号和题号（q1/q2…），不知道就先看题目集列表。`,
      inputSchema: z.object({
        questionSetId: z.string().describe('题目集编号，来自 generateInterviewQuestions 或求职助手面板'),
        questionId: z.string().describe('题号，例如 q1'),
        answer: z.string().describe('我的回答原文')
      }),
      async execute({ questionSetId, questionId, answer }) {
        const result = await coach.evaluateAnswer({ questionSetId, questionId, answer, userId })
        return { text: result.text, score: result.score ?? null, practiceId: result.practiceId || '' }
      }
    })
  }
}

// 本场景没有需要确认后才执行的副作用操作
function approvalTools() {
  return {}
}

function approvalMessage(input) {
  return `确认执行求职助手操作：${input?.toolName || ''}？`
}

async function executeApproval({ toolName }) {
  return { ok: false, message: `求职场景不支持审批操作：${toolName}` }
}

/**
 * 上传简历/ JD 后的钩子。求职场景不需要额外登记——
 * 业务记录以"诊断/草稿/题目集"为单位，上传只是备料。
 * 保留空实现是为了插件契约完整（底座会调它）。
 */
async function onDocumentIngested() {
  return
}

/**
 * 删除求职记录。三类端点：单条 / 某一类全部 / 四类全部。
 * ★ 只删 jobseeker.json 里的业务记录，不碰上传的简历 JD、向量库、聊天会话。
 * ★ userId 每个请求从 req.user 取：路由注册时没有登录用户，捕获 ctx 会越权。
 */
async function handleDeleteRecords(req, res, ctx) {
  const kind = req.params?.kind
  const id = req.params?.id
  if (kind !== undefined && !store.KINDS.has(kind)) {
    return res.status(400).json({ error: `未知的记录类型：${kind}` })
  }
  try {
    const userId = req.user?.userId || ctx.userId || ''
    let deleted
    if (id !== undefined) {
      deleted = (await store.remove(kind, id, userId)) ? 1 : 0
    } else if (kind !== undefined) {
      deleted = await store.clear(kind, userId)
    } else {
      deleted = await store.clearAll(userId)
    }
    return res.json({ ok: true, deleted })
  } catch (err) {
    console.error('删除求职助手记录失败', err)
    return res.status(500).json({ error: err.message })
  }
}

/**
 * 结构化数据接口：求职助手面板一次拉全部业务记录（自己用的规模，量很小）。
 * ★ userId 必须每个请求从 req.user 取，不能在注册时从 ctx 捕获——
 *   路由只在进程启动时注册一次，那时没有登录用户。
 */
function routes(ctx) {
  return [
    {
      // 文档面板的「简历标识」下拉：字段形状与 entityField / entityLabelField 对齐
      path: '/api/resumes',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const resumes = await getCandidates(userId)
          res.json({ ok: true, data: resumes.map(item => ({
            candidateId: item.key,
            name: String(item.fileName || item.key).replace(/\.[^.]+$/, ''),
            fileName: item.fileName,
            chunkCount: item.chunkCount
          })) })
        } catch (err) {
          console.error('获取简历列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    },
    {
      // 文档面板的「岗位标识」下拉。招聘插件不加载时这个端点由本场景提供，
      // 路径与招聘场景保持一致，前端仍然只读场景下发的 referenceEndpoint。
      path: '/api/jobs',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const jobs = await getJobs(userId)
          res.json({ ok: true, data: jobs.map(job => ({
            jobId: job.key, fileName: job.fileName, chunkCount: job.chunkCount
          })) })
        } catch (err) {
          console.error('获取岗位列表失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    },
    {
      path: '/api/jobseeker/overview',
      handler: async (req, res) => {
        try {
          const userId = req.user?.userId || ctx.userId || ''
          const [diagnoses, drafts, questionSets, practices] = await Promise.all([
            store.listDiagnoses(userId),
            store.listDrafts(userId),
            store.listQuestionSets(userId),
            store.listPractices(userId)
          ])
          res.json({ ok: true, data: { diagnoses, drafts, questionSets, practices } })
        } catch (err) {
          console.error('获取求职助手数据失败', err)
          res.status(500).json({ error: err.message })
        }
      }
    },
    {
      method: 'delete',
      path: '/api/jobseeker/records/:kind/:id',
      handler: (req, res) => handleDeleteRecords(req, res, ctx)
    },
    {
      method: 'delete',
      path: '/api/jobseeker/records/:kind',
      handler: (req, res) => handleDeleteRecords(req, res, ctx)
    },
    {
      method: 'delete',
      path: '/api/jobseeker/records',
      handler: (req, res) => handleDeleteRecords(req, res, ctx)
    }
  ]
}

module.exports = {
  id: 'jobseeker',
  label: '求职简历与面试助手',
  serverTools,
  approvalTools,
  approvalMessage,
  executeApproval,
  onDocumentIngested,
  routes
}
