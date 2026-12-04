'use strict'

/**
 * 客户侧唯一与 AI-Server 打交道的地方：全部走统一 SDK。
 * 业务代码不认识 /v1、/agui，也不自己拼 fetch / SSE 解析。
 */
const path = require('node:path')
const { randomUUID } = require('node:crypto')
const { config } = require('./config.cjs')
const store = require('./store.cjs')

const SDK_ENTRY = path.resolve(__dirname, '../../../client/node/index.cjs')
const { createAiClient } = require(SDK_ENTRY)

let client = null

function authConfig() {
  if (config.apiKey) return { mode: 'apiKey', credential: config.apiKey }
  if (config.ssoSecret) {
    return {
      mode: 'ssoTicket',
      sub: 'pilot-operator',
      name: '试点系统操作员',
      issuer: config.ssoIssuer || 'oa',
      secret: config.ssoSecret
    }
  }
  throw new Error('尚未配置 AI_SERVER_API_KEY（或 AI_SSO_SECRET），请先配置 demo/.env')
}

function getClient() {
  if (!client) {
    client = createAiClient({
      baseUrl: config.baseUrl,
      tenantId: config.tenantId || undefined,
      auth: authConfig(),
      chat: { transport: 'agui' },
      webhook: { secret: config.webhookSecret || undefined }
    })
  }
  return client
}

function buildPrompt(candidate, job) {
  return `你是「${job.title}」岗位的简历初筛助手。请只根据下面给出的岗位 JD 与候选人简历做评估。

严格要求：
1. 只输出一个 JSON 对象，不要输出 Markdown 代码块，不要输出解释性前后缀；
2. score 为 0-100 的整数；recommendation 只能是 advance / hold / reject；
3. strengths、risks、interviewQuestions 各为字符串数组，每项不超过 40 字；
4. summary 不超过 80 字。

评分权重：技能匹配 50%，相关经验 30%，教育背景与稳定性 20%。明显硬性条件不满足时 recommendation 必须为 reject。
若系统注入的长期记忆包含客户明确制定的招聘规则或面试官偏好，规则优先于上述默认权重；未覆盖的部分仍按默认权重评估。

输出 JSON 结构：
{"score":0,"recommendation":"advance","strengths":[],"risks":[],"summary":"","interviewQuestions":[]}

===== 岗位 JD =====
${job.jd}

===== 候选人 =====
姓名：${candidate.name}
候选人编号：${candidate.id}
工作年限：${candidate.years} 年
学历：${candidate.education}
技能标签：${candidate.skills.join('、')}

===== 简历正文 =====
${candidate.resume}`
}

function extractJson(text) {
  if (!text) return null
  let s = String(text).trim()
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) s = fence[1].trim()
  const start = s.indexOf('{')
  const end = s.lastIndexOf('}')
  if (start >= 0 && end > start) s = s.slice(start, end + 1)
  try {
    return JSON.parse(s)
  } catch {
    return null
  }
}

function normalizeResult(raw, fallbackText) {
  const parsed = extractJson(raw)
  if (!parsed || typeof parsed !== 'object') {
    return {
      score: null,
      recommendation: 'hold',
      strengths: [],
      risks: ['AI 输出未能解析为结构化 JSON，请人工复核'],
      summary: (fallbackText || '').slice(0, 300),
      interviewQuestions: [],
      rawText: (fallbackText || '').slice(0, 4000),
      parseFailed: true
    }
  }
  const rec = ['advance', 'hold', 'reject'].includes(parsed.recommendation) ? parsed.recommendation : 'hold'
  const score = Number.isFinite(Number(parsed.score)) ? Math.max(0, Math.min(100, Number(parsed.score))) : null
  const arr = (v) => Array.isArray(v) ? v.filter(x => typeof x === 'string').map(x => x.slice(0, 200)) : []
  return {
    score,
    recommendation: rec,
    strengths: arr(parsed.strengths).slice(0, 8),
    risks: arr(parsed.risks).slice(0, 8),
    summary: String(parsed.summary || '').slice(0, 500),
    interviewQuestions: arr(parsed.interviewQuestions).slice(0, 8),
    parseFailed: false
  }
}

async function runScreening({ candidateId, jobId, operator, emit, onCreated }) {
  const state = store.get()
  const candidate = store.findCandidate(candidateId)
  const job = store.findJob(jobId)
  if (!candidate || !job) throw new Error('候选人或岗位不存在')

  const now = Date.now()
  const run = {
    id: `RUN-${now}-${randomUUID().slice(0, 6)}`,
    threadId: `pilot-${candidateId}-${now}`,
    candidateId,
    candidateName: candidate.name,
    jobId,
    jobTitle: job.title,
    operator: operator || '试点操作员',
    status: 'running',
    startedAt: now,
    finishedAt: null,
    events: [],
    result: null,
    usage: null,
    memory: { injectedIds: [], stats: { total: 0, core: 0, retrieved: 0 } },
    error: null,
    webhookNotifiedAt: null
  }
  store.upsertRun(run)
  candidate.status = 'screening'
  store.save()
  if (typeof onCreated === 'function') onCreated(run)
  emit?.({ kind: 'status', status: 'running', runId: run.id, candidateId })

  let text = ''
  try {
    const ai = getClient()
    const stream = ai.chat({
      transport: 'agui',
      threadId: run.threadId,
      runId: run.id,
      sessionId: `pilot-${candidateId}`,
      messages: [{ role: 'user', content: buildPrompt(candidate, job) }],
      state: { pilotCandidateId: candidateId, pilotJobId: jobId }
    })

    for await (const ev of stream) {
      const item = { at: Date.now(), ...ev }
      run.events.push(item)
      if (run.events.length > 600) run.events.shift()
      if (ev.type === 'text') text += ev.delta || ''
      if (ev.type === 'usage') run.usage = ev
      if (ev.type === 'memory') {
        run.memory = {
          injectedIds: Array.isArray(ev.injectedIds) ? ev.injectedIds : [],
          stats: ev.stats || { total: 0 }
        }
      }
      if (ev.type === 'error') throw new Error(ev.message || 'AI 流式返回错误')
      emit?.({ kind: 'sdk', runId: run.id, event: ev })
    }

    const result = normalizeResult(text, text)
    run.result = result
    run.status = 'done'
    run.finishedAt = Date.now()
    candidate.screening = {
      ...result,
      runId: run.id,
      model: run.usage?.model || '',
      screenedAt: run.finishedAt,
      operator: run.operator,
      memory: run.memory
    }
    candidate.status = 'review'
    store.save()
    emit?.({ kind: 'status', status: 'done', runId: run.id, candidateId, result })
  } catch (err) {
    run.status = 'failed'
    run.finishedAt = Date.now()
    run.error = err?.message || String(err)
    candidate.status = 'new'
    store.save()
    emit?.({ kind: 'status', status: 'failed', runId: run.id, candidateId, error: run.error })
  } finally {
    store.upsertRun(run)
  }

  return run
}

const RULE_PREFIX = '【星河人才·'

function ruleText(jobId, content) {
  return `${RULE_PREFIX}${jobId}】${String(content || '').trim()}`
}

function parseRule(memory) {
  const match = String(memory.content || '').match(/^【星河人才·([^】]+)】([\s\S]*)$/)
  if (!match) return null
  return { jobId: match[1], content: match[2].trim() }
}

/**
 * 列出当前真正生效的岗位规则。
 * AI-Server 的 /api/memory 是事实来源；本地 memoryRules 只保存 jobId 映射，
 * 防止 judge 重写句子后丢失岗位归属。已被取代/删除的远端条目不会出现在这里。
 */
async function listJobRules() {
  const response = await getClient().memory.list()
  const active = Array.isArray(response.data) ? response.data : []
  const activeById = new Map(active.map(m => [String(m.id), m]))
  const local = Array.isArray(store.get().memoryRules) ? store.get().memoryRules : []
  const rows = []
  const seen = new Set()

  for (const item of local) {
    const memory = activeById.get(String(item.memoryId))
    if (!memory) continue
    rows.push({
      memoryId: memory.id,
      jobId: item.jobId,
      content: item.content,
      category: memory.category,
      importance: memory.importance,
      createdAt: memory.createdAt,
      lastUsedAt: memory.lastUsedAt
    })
    seen.add(String(memory.id))
  }

  for (const memory of active) {
    if (seen.has(String(memory.id))) continue
    const parsed = parseRule(memory)
    if (!parsed) continue
    rows.push({
      memoryId: memory.id,
      jobId: parsed.jobId,
      content: parsed.content,
      category: memory.category,
      importance: memory.importance,
      createdAt: memory.createdAt,
      lastUsedAt: memory.lastUsedAt
    })
  }

  return rows.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
}

async function addJobRule({ jobId, content }) {
  const job = store.findJob(String(jobId || ''))
  const text = String(content || '').trim()
  if (!job) throw new Error('岗位不存在')
  if (!text) throw new Error('请填写岗位规则')
  if (text.length > 160) throw new Error('岗位规则不能超过 160 字')

  const result = await getClient().memory.add(ruleText(job.id, text))
  // judge 可能改写句子并去掉岗位前缀，因此以远端 memory id 为主键建立业务映射。
  const response = await getClient().memory.list()
  const active = Array.isArray(response.data) ? response.data : []
  let memory = result.id ? active.find(m => String(m.id) === String(result.id)) : null

  // NOOP（judge 判定已覆盖）没有新 id：按标点分句后的重合度找回已有事实。
  if (!memory) {
    const compact = value => String(value || '').replace(/[\s，。；、：,.;:]/g, '')
    const segments = text.split(/[，。；、：,.;:]/).map(compact).filter(x => x.length >= 4)
    let bestScore = 0
    for (const item of active) {
      const hay = compact(item.content)
      const score = segments.filter(segment => hay.includes(segment)).length
      if (score > bestScore) { bestScore = score; memory = item }
    }
    if (bestScore === 0) memory = null
  }

  if (!memory) {
    throw new Error(result.message || '记忆服务未返回可确认的条目，请刷新后重试')
  }

  const saved = {
    memoryId: memory.id,
    jobId: job.id,
    content: text,
    category: memory.category,
    importance: memory.importance,
    createdAt: memory.createdAt,
    lastUsedAt: memory.lastUsedAt
  }
  const state = store.get()
  state.memoryRules = (state.memoryRules || []).filter(r => String(r.memoryId) !== String(saved.memoryId))
  state.memoryRules.push({ memoryId: saved.memoryId, jobId: job.id, content: saved.content, createdAt: Date.now() })
  store.save()
  return { ...saved, message: result.message || '已记住，之后所有初筛会话都会生效' }
}

async function removeJobRule(memoryId) {
  if (!memoryId) throw new Error('缺少 memoryId')
  await getClient().memory.remove(memoryId)
  const state = store.get()
  state.memoryRules = (state.memoryRules || []).filter(r => String(r.memoryId) !== String(memoryId))
  store.save()
  return { ok: true, memoryId }
}

async function health() {
  try {
    return await getClient().health()
  } catch (err) {
    return { ok: false, error: err?.message || String(err) }
  }
}

function configFragment() {
  try {
    return getClient().mcp.configFragment({ name: 'seed-pilot', url: `${config.baseUrl}/mcp` })
  } catch (err) {
    return `/* ${err.message} */`
  }
}

module.exports = { getClient, runScreening, listJobRules, addJobRule, removeJobRule, health, configFragment, authConfig }
