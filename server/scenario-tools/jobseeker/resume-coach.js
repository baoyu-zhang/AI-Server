/**
 * resume-coach.js —— 求职场景的领域逻辑：诊断 / 改写 / 出题 / 答题反馈
 *
 * ===== 这个模块的服务对象不是 HR，是应聘者本人 =====
 * 招聘场景问的是"这个人配不配这个岗"；这里问的是"我这份简历怎么讲得更准、
 * 这个岗位会怎么问我、我答得到不到位"。视角反过来了，但反幻觉的闸门必须更严——
 * HR 场景里模型编证据最多冤枉一个候选人；求职场景里模型帮人编项目，
 * 受害的是使用者本人（面试被当场戳穿）。
 *
 * ===== 三层闸门（都在代码里，不指望 prompt 自觉）=====
 * ① 原文校验：模型给出的每一句"原文摘录"必须能在检索出的原文里找到，
 *    复用 score-resume 的 verifyEvidence（它修过"补个句号就误杀真证据"的坑）。
 * ② 数字校验：改写后的段落里新出现的阿拉伯数字，必须在原文里出现过。
 *    模型最爱编的是"提升 40%""带 5 人团队"，这一层直接把这类条目拦下。
 *    局限：中文数字（"三年""五个人"）抓不到，所以输出里仍标注"采用前请本人核对"。
 * ③ 事实缺口单列：需要本人补充的内容进 needsConfirm，绝不写进改写正文。
 *
 * ===== 为什么改写结果叫"草稿"而不是直接改简历 =====
 * 原简历在向量库里，覆盖是不可逆的（删旧片段再插新片段）。草稿只存 JSON，
 * 能对照、能丢弃、能基于同一版重改。用户自己确认好了再决定要不要采用。
 *
 * 本模块不认识 express / AG-UI，可被脚本直接调用做评测。
 */
const { generateText, Output } = require('ai')
const { z } = require('zod')
const path = require('node:path')
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') })

const modelProvider = require('../../model-provider')
const { getAllItems } = require('../../rag-vector')
const { verifyEvidence } = require('../../score-resume')
const store = require('./jobseeker-store')

const MODEL_JUDGE = process.env.MODEL_JUDGE || 'deepseek-chat'
// 简历切块全量读出，最多 30 段（约 2.4 万字）。再多模型上下文吃不下，
// 而诊断/改写要求"原文摘录能对上"，只给 topK 会把片段外的证据误判成编造。
const MAX_CHUNKS = 30

function model() {
  return modelProvider.createProvider(process.env.DEEPSEEK_API_KEY)(MODEL_JUDGE)
}

/**
 * 按业务字段读一份材料的全文（按 chunkIndex 排序）。
 * userId 过滤口径与 rag-vector 的 visibilityFilter 一致：有主的只归本人，无主旧数据可见。
 */
async function readMaterial({ field, value, userId }) {
  const items = await getAllItems()
  return items
    .filter(item => {
      const meta = item.metadata || {}
      if (userId && meta.userId && meta.userId !== userId) return false
      return String(meta[field] || '') === String(value)
    })
    .map(item => ({
      content: String(item.metadata?.content || item.content || ''),
      fileName: item.metadata?.fileName || '',
      chunkIndex: Number(item.metadata?.chunkIndex ?? 0)
    }))
    .filter(row => row.content.trim())
    .sort((a, b) => a.chunkIndex - b.chunkIndex)
    .slice(0, MAX_CHUNKS)
}

function materialText(rows) {
  return rows.map((row, i) => `[片段${i + 1}] ${row.content}`).join('\n\n')
}

function numbersOf(text) {
  return new Set(String(text || '').match(/\d+(?:\.\d+)?/g) || [])
}

/** 改写里出现但原文没有的数字。返回数组便于直接展示给用户 */
function inventedNumbers(rewritten, sourceText) {
  const allowed = numbersOf(sourceText)
  return [...numbersOf(rewritten)].filter(n => !allowed.has(n))
}

function normalizeEnum(value, allowed, fallback) {
  return allowed.includes(value) ? value : fallback
}

const PROBLEM_TYPES = ['缺证据', '表述模糊', '与岗位无关', '结构问题', '其他']

const diagnoseSchema = z.object({
  issues: z.array(z.object({
    original: z.string().describe('从简历原文逐字摘出的一句话，不得改写、不得合并'),
    problem: z.string(),
    detail: z.string().describe('具体哪里不清楚，一句话'),
    suggestion: z.string().describe('建议本人补充什么事实，不要替他编')
  })).max(12)
})

/**
 * 简历诊断：找"有结论没证据"的表述。
 * 不打分、不裁定，只指出哪句话需要本人补事实——这是"辅助"和"代写"的分界。
 */
async function diagnose({ candidateId, jobId, userId }) {
  const resumeRows = await readMaterial({ field: 'candidateId', value: candidateId, userId })
  if (!resumeRows.length) return { ok: false, text: `没有找到简历「${candidateId}」，先在「文档」页上传并填写简历标识` }
  const jdRows = jobId ? await readMaterial({ field: 'jobId', value: jobId, userId }) : []
  if (jobId && !jdRows.length) return { ok: false, text: `没有找到岗位「${jobId}」的 JD，检查 jobId 或先上传 JD` }

  const resumeText = materialText(resumeRows)
  const extra = jdRows.length
    ? `\n\n目标岗位 JD（只用来判断相关性，不要据此替他添加经历）：\n${materialText(jdRows)}`
    : ''

  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: diagnoseSchema }),
    temperature: 0,
    prompt: `你是简历诊断助手，服务的是简历作者本人。下面是一份简历原文${extra}。

请挑出最多 8 处最值得改的表述，规则：
1. original 必须从[片段]里逐字摘出一整句，不要改写、不要拼接两句、不要自己造句。
2. problem 只能从这五类里选一个：缺证据 / 表述模糊 / 与岗位无关 / 结构问题 / 其他。
3. 只指出"这句话缺什么证据/哪里说不清"，建议写成"你可以补一句什么事实"。
3. 绝对不要替作者编造项目、数字、公司、时间。需要本人补充的，写进 suggestion，并说明这是待确认信息。
4. 没有 JD 时只诊断表达，不要猜他想投什么岗位。

简历原文：
${resumeText}`
  })

  const kept = []
  const rejected = []
  for (const item of output?.issues || []) {
    if (!verifyEvidence(item.original, resumeText)) {
      rejected.push({ reason: '原文里找不到这句话', original: item.original })
      continue
    }
    kept.push({
      original: String(item.original).trim(),
      // 模型偶尔会给出白名单外的细分类型（如"缺量化指标"）。那是有效信息，
      // 截断后保留原文，比一律塞进"其他"对使用者更有用；白名单只用于提示词约束。
      problem: normalizeEnum(item.problem, PROBLEM_TYPES, String(item.problem || '其他').trim().slice(0, 12)),
      detail: String(item.detail || '').trim(),
      suggestion: String(item.suggestion || '').trim()
    })
  }

  const record = await store.addDiagnosis({ candidateId, jobId: jobId || '', items: kept, rejected }, userId)
  const lines = kept.map((item, i) => `${i + 1}. [${item.problem}] 原文：「${item.original}」\n   问题：${item.detail}\n   建议补充：${item.suggestion}`)
  const text = [
    `简历「${candidateId}」诊断出 ${kept.length} 处可改点${rejected.length ? `（另有 ${rejected.length} 条因原文对不上被丢弃）` : ''}。`,
    ...lines,
    '以上只是表达与证据的诊断，不替你添加任何经历；采用前请本人核对事实。',
    `诊断编号 ${record.id}，可用 rewriteResumeForJD 基于它生成改写草稿。`
  ].join('\n')
  return { ok: true, text, diagnosisId: record.id, items: kept, rejected, sources: resumeRows }
}

const rewriteSchema = z.object({
  rewrites: z.array(z.object({
    original: z.string().describe('从简历原文逐字摘出，不得改写'),
    rewritten: z.string().describe('改写后的表述，只能用原文已有的事实'),
    reason: z.string().describe('为什么这样改，一句话'),
    facts: z.array(z.string()).describe('支撑这次改写的原文句子，逐字摘出')
  })).max(8),
  needsConfirm: z.array(z.string()).describe('想写但原文没有依据、需要本人确认的内容')
})

/**
 * 按 JD 生成改写草稿。
 * 关键：不覆盖原简历，只生成可对照的草稿；新出现的数字直接拦下。
 */
async function rewriteResumeForJD({ candidateId, jobId, userId, focus = '' }) {
  const resumeRows = await readMaterial({ field: 'candidateId', value: candidateId, userId })
  if (!resumeRows.length) return { ok: false, text: `没有找到简历「${candidateId}」` }
  const jdRows = jobId ? await readMaterial({ field: 'jobId', value: jobId, userId }) : []
  const resumeText = materialText(resumeRows)
  const jdText = jdRows.length ? materialText(jdRows) : '（未提供 JD，按通用清晰度改写）'

  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: rewriteSchema }),
    temperature: 0,
    prompt: `你是简历改写助手，服务的是简历作者本人。把下面的表述改得更准确、更贴近 JD。

红线（违反会导致整条被程序丢弃）：
1. original 和 facts 里的每一句都必须逐字摘自简历原文。
2. rewritten 只能重新排列、强调原文已有事实。不得新增任何原文没有的数字、项目、公司、时间、技术栈、成果。
3. 想写但原文没有依据的内容，放进 needsConfirm，不要写进 rewritten。
4. 不要编造百分比和人数——这是程序会直接拦截的错误。

${focus ? `本次重点：${focus}\n` : ''}
JD：
${jdText}

简历原文：
${resumeText}`
  })

  const kept = []
  const rejected = []
  for (const item of output?.rewrites || []) {
    if (!verifyEvidence(item.original, resumeText)) {
      rejected.push({ original: item.original, reason: '原文摘录对不上' })
      continue
    }
    const facts = Array.isArray(item.facts) ? item.facts : []
    if (!facts.length || !facts.every(f => verifyEvidence(f, resumeText))) {
      rejected.push({ original: item.original, reason: '缺原文依据' })
      continue
    }
    const invented = inventedNumbers(item.rewritten, `${resumeText} ${facts.join(' ')}`)
    if (invented.length) {
      rejected.push({ original: item.original, reason: `改写里出现了原文没有的数字：${invented.join('、')}` })
      continue
    }
    kept.push({
      original: String(item.original).trim(),
      rewritten: String(item.rewritten || '').trim(),
      reason: String(item.reason || '').trim(),
      facts
    })
  }

  const needsConfirm = (output?.needsConfirm || []).map(item => String(item).trim()).filter(Boolean)
  const record = await store.addDraft({
    candidateId, jobId: jobId || '', items: kept, rejected, needsConfirm
  }, userId)

  const lines = kept.map((item, i) => `${i + 1}. 原：「${item.original}」\n   改：「${item.rewritten}」\n   理由：${item.reason}`)
  const text = [
    `已生成改写草稿「${record.id}」：${kept.length} 条建议${rejected.length ? `，${rejected.length} 条被闸门拦下` : ''}。`,
    ...lines,
    needsConfirm.length ? `\n需要你本人确认后才能写（AI 没帮你编）：${needsConfirm.map(x => `「${x}」`).join('、')}` : '',
    '草稿没有改动原简历。采用前逐条核对事实，尤其是中文数字和成果描述——程序只拦得住阿拉伯数字。'
  ].filter(Boolean).join('\n')
  return { ok: true, text, draftId: record.id, items: kept, rejected, needsConfirm, sources: resumeRows }
}

const QUESTION_TYPES = ['基础概念', '项目深挖', '场景设计', '行为面试']

const questionSchema = z.object({
  questions: z.array(z.object({
    question: z.string(),
    category: z.string(),
    point: z.string().describe('这道题在考什么'),
    evidence: z.string().describe('从简历或 JD 逐字摘出的一句话，说明为什么问他这题')
  })).max(20)
})

/**
 * 生成面试题：JD 驱动（覆盖面）+ 简历驱动（防背题）。
 * evidence 必须来自简历或 JD 原文——否则模型会围绕它自己编的项目出题。
 */
async function generateInterviewQuestions({ candidateId, jobId, userId, count = 10, focus = '' }) {
  const n = Math.min(Math.max(Math.floor(Number(count) || 10), 1), 20)
  const resumeRows = await readMaterial({ field: 'candidateId', value: candidateId, userId })
  if (!resumeRows.length) return { ok: false, text: `没有找到简历「${candidateId}」` }
  const jdRows = jobId ? await readMaterial({ field: 'jobId', value: jobId, userId }) : []
  if (!jdRows.length) return { ok: false, text: '没有 JD。生成面试题需要上传岗位 JD 并填写 jobId' }

  const resumeText = materialText(resumeRows)
  const jdText = materialText(jdRows)
  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: questionSchema }),
    temperature: 0,
    prompt: `你是面试官助手。根据下面的 JD 和候选人简历，出 ${n} 道面试题。

要求：
1. 一半按 JD 出（考岗位要求），一半按简历出（深挖他自己写过的项目，防止背模板题）。
2. 四种类别混合：基础概念 / 项目深挖 / 场景设计 / 行为面试。
3. evidence 必须从简历或 JD 里逐字摘出一句话，说明这题为什么问他。程序会校验，对不上就丢弃这题。
4. 不要问简历和 JD 里都没有依据的内容；不要声称这是某公司的真题。
${focus ? `5. 本次重点：${focus}\n` : ''}
JD：
${jdText}

简历：
${resumeText}`
  })

  const kept = []
  const rejected = []
  for (const item of output?.questions || []) {
    if (!verifyEvidence(item.evidence, `${resumeText}\n${jdText}`)) {
      rejected.push({ question: item.question, reason: '原文里找不到出题依据' })
      continue
    }
    kept.push({
      id: `q${kept.length + 1}`,
      question: String(item.question || '').trim(),
      category: normalizeEnum(item.category, QUESTION_TYPES, '项目深挖'),
      point: String(item.point || '').trim(),
      evidence: String(item.evidence || '').trim()
    })
    if (kept.length >= n) break
  }

  const record = await store.addQuestionSet({
    candidateId, jobId, items: kept, rejected, focus
  }, userId)
  const lines = kept.map((item, i) => `${i + 1}. [${item.category}] ${item.question}\n   考点：${item.point}\n   依据：「${item.evidence}」`)
  const text = [
    `已生成题目集「${record.id}」，共 ${kept.length} 题${rejected.length ? `（${rejected.length} 题因依据对不上被丢弃）` : ''}。`,
    ...lines,
    '答题时用 evaluateAnswer 并提供题目集编号与题号（q1、q2…）。'
  ].join('\n')
  return { ok: true, text, questionSetId: record.id, items: kept, rejected, sources: [...resumeRows, ...jdRows] }
}

const evaluateSchema = z.object({
  score: z.number(),
  covered: z.array(z.string()),
  missing: z.array(z.string()),
  evidenceQuote: z.string().describe('从简历原文逐字摘出的一句话：答案里哪句话有简历事实支撑'),
  feedback: z.string().describe('具体怎么改，一句话')
})

/**
 * 答题反馈：按"考点覆盖 + 简历证据"给分，不按模型的主观印象。
 * evidenceQuote 校验不过时分数封顶 40——和招聘场景"编证据同分等于机制失效"是同一个坑。
 */
async function evaluateAnswer({ questionSetId, questionId, answer, userId }) {
  const set = await store.getQuestionSet(questionSetId, userId)
  if (!set) return { ok: false, text: `没有找到题目集「${questionSetId}」` }
  const question = set.items.find(item => item.id === questionId)
  if (!question) {
    return { ok: false, text: `题目集「${questionSetId}」里没有题号「${questionId}」，可选：${set.items.map(x => x.id).join('、')}` }
  }
  if (!String(answer || '').trim()) return { ok: false, text: '答案不能为空' }

  const resumeRows = await readMaterial({ field: 'candidateId', value: set.candidateId, userId })
  if (!resumeRows.length) return { ok: false, text: `简历「${set.candidateId}」已被删除，无法核对答案里的证据` }
  const resumeText = materialText(resumeRows)

  const { output } = await generateText({
    model: model(),
    output: Output.object({ schema: evaluateSchema }),
    temperature: 0,
    prompt: `你是面试反馈助手。针对这道题评估回答，服务对象是答题人本人。

题目：${question.question}
考点：${question.point}
出题依据：${question.evidence}
回答：${answer}

规则：
1. covered 写回答里真正答到的考点；missing 写漏掉的考点。都要具体，不要"表达不够清晰"这种空话。
2. evidenceQuote 必须从简历原文逐字摘出一句：回答里哪句话有简历事实支撑。摘不出来就留空——程序会校验，编造会扣分。
3. score 按考点覆盖度给 0-100，不要因为措辞好听就加分。
4. feedback 只给一条最值得先改的建议。

简历原文：
${resumeText}`
  })

  const evidenceOk = verifyEvidence(output?.evidenceQuote, resumeText)
  const score = Math.min(100, Math.max(0, Math.round(Number(output?.score) || 0)))
  const finalScore = evidenceOk ? score : Math.min(score, 40)
  const record = await store.addPractice({
    questionSetId, questionId, question: question.question,
    answer: String(answer), score: finalScore,
    covered: output?.covered || [], missing: output?.missing || [],
    evidenceQuote: output?.evidenceQuote || '', evidenceOk,
    feedback: String(output?.feedback || '').trim()
  }, userId)

  const text = [
    `这道题 ${finalScore} 分${evidenceOk ? '' : '（答案里的证据在简历原文里找不到，已封顶 40 分）'}。`,
    `答到：${(output?.covered || []).join('、') || '无'}`,
    `漏掉：${(output?.missing || []).join('、') || '无'}`,
    `简历支撑：「${output?.evidenceQuote || '未找到'}」`,
    `建议：${output?.feedback || '补充具体事实'}`,
    `练习记录 ${record.id}。改完简历后可以重新生成题目集再练一轮。`
  ].join('\n')
  return { ok: true, text, practiceId: record.id, score: finalScore, evidenceOk, record }
}

module.exports = {
  diagnose, rewriteResumeForJD, generateInterviewQuestions, evaluateAnswer,
  // 导出给单测：闸门本身要能被单独打（真证据不误杀、编造数字必拦）
  verifyEvidence, inventedNumbers, readMaterial
}
