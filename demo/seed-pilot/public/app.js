'use strict'

const state = {
  bootstrap: null,
  memoryRules: [],
  selectedId: null,
  es: null,
  pendingDecision: null,
  currentView: 'candidates'
}

const $ = (id) => document.getElementById(id)

function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

async function api(url, options = {}) {
  const init = { ...options }
  if (init.body && typeof init.body !== 'string') {
    init.headers = { 'Content-Type': 'application/json', ...(init.headers || {}) }
    init.body = JSON.stringify(init.body)
  }
  const res = await fetch(url, init)
  const data = await res.json().catch(() => ({}))
  if (!res.ok) {
    const err = new Error(data.error || `请求失败 ${res.status}`)
    err.data = data
    throw err
  }
  return data
}

function toast(msg) {
  const el = $('toast')
  el.textContent = msg
  el.classList.remove('hidden')
  clearTimeout(toast._t)
  toast._t = setTimeout(() => el.classList.add('hidden'), 3200)
}

function statusTag(status) {
  const map = {
    new: ['待初筛', ''], screening: ['初筛中', 'tag-blue'], review: ['待决策', 'tag-amber'],
    interview: ['进入面试', 'tag-green'], hold: ['待定', 'tag-amber'], rejected: ['已淘汰', 'tag-red']
  }
  const [label, cls] = map[status] || [status, '']
  return `<span class="tag ${cls}">${esc(label)}</span>`
}

function recTag(rec) {
  const map = {
    advance: ['建议进入面试', 'tag-green'], hold: ['建议待定', 'tag-amber'], reject: ['建议淘汰', 'tag-red']
  }
  const [label, cls] = map[rec] || [rec || '未初筛', '']
  return `<span class="tag ${cls}">${esc(label)}</span>`
}

async function load() {
  state.bootstrap = await api('/api/bootstrap')
  state.memoryRules = Array.isArray(state.bootstrap.memoryRules) ? state.bootstrap.memoryRules : []
  const select = $('jobFilter')
  const current = select.value
  select.innerHTML = '<option value="">全部岗位</option>' +
    state.bootstrap.jobs.map(j => `<option value="${esc(j.id)}">${esc(j.title)}</option>`).join('')
  select.value = current
  $('sideUrl').textContent = state.bootstrap.config.baseUrl
  renderCandidates()
  renderRuns()
  renderMemory()
}

function filteredCandidates() {
  const jobId = $('jobFilter').value
  const kw = $('searchInput').value.trim().toLowerCase()
  return state.bootstrap.candidates.filter(c => {
    if (jobId && c.jobId !== jobId) return false
    if (!kw) return true
    const hay = [c.name, c.id, c.education, ...c.skills].join(' ').toLowerCase()
    return hay.includes(kw)
  })
}

function renderCandidates() {
  const list = filteredCandidates()
  $('candidateCount').textContent = `共 ${list.length} 人 · AI 已初筛 ${list.filter(c => c.screening).length} 人`
  $('candidateEmpty').hidden = list.length > 0
  $('candidateRows').innerHTML = list.map(c => {
    const job = state.bootstrap.jobs.find(j => j.id === c.jobId)
    const score = c.screening?.score != null ? `<span class="score">${esc(c.screening.score)}</span>` : '<span class="hint">--</span>'
    const run = state.bootstrap.runs.find(r => r.candidateId === c.id)
    return `<tr data-id="${esc(c.id)}">
      <td><div class="person"><div class="avatar">${esc(c.name.slice(0, 1))}</div><div><div class="person-name">${esc(c.name)}</div><div class="person-meta">${esc(c.id)} · ${esc(c.years)} 年经验</div></div></div></td>
      <td>${esc(job?.title || c.jobId)}</td>
      <td>${score}</td>
      <td>${recTag(c.screening?.recommendation)}</td>
      <td>${statusTag(c.status)}</td>
      <td>${run ? `<span class="tag ${run.status === 'done' ? 'tag-green' : run.status === 'failed' ? 'tag-red' : 'tag-blue'}">${esc(run.status)}</span>` : '<span class="hint">未运行</span>'}</td>
      <td><button class="btn btn-primary btn-sm" data-screen="${esc(c.id)}">开始 AI 初筛</button></td>
    </tr>`
  }).join('')
}

function renderRuns() {
  const rows = state.bootstrap.runs
  $('runRows').innerHTML = rows.length ? rows.map(r => `<tr data-run="${esc(r.id)}">
    <td><code>${esc(r.id)}</code></td>
    <td><div class="person-name">${esc(r.candidateName)}</div><div class="person-meta">${esc(r.jobTitle)}</div></td>
    <td><span class="tag ${r.status === 'done' ? 'tag-green' : r.status === 'failed' ? 'tag-red' : 'tag-blue'}">${esc(r.status)}</span></td>
    <td>${r.usage ? esc((r.usage.inputTokens || 0) + ' / ' + (r.usage.outputTokens || 0)) : '--'}</td>
    <td>${r.webhookNotifiedAt ? '<span class="tag tag-green">已收到</span>' : '<span class="hint">未收到</span>'}</td>
    <td>${new Date(r.startedAt).toLocaleString('zh-CN')}</td>
    <td><button class="btn btn-ghost btn-sm" data-viewrun="${esc(r.id)}">查看事件</button></td>
  </tr>`).join('') : '<tr><td colspan="7" class="empty">还没有运行记录，去候选人库点一次「开始 AI 初筛」</td></tr>'
}

function renderMemory() {
  if (!state.bootstrap) return
  const select = $('memoryJob')
  const current = select.value
  select.innerHTML = state.bootstrap.jobs.map(j => `<option value="${esc(j.id)}">${esc(j.title)}</option>`).join('')
  select.value = state.bootstrap.jobs.some(j => j.id === current) ? current : (state.bootstrap.jobs[0]?.id || '')

  const list = $('memoryRuleList')
  if (!state.memoryRules.length) {
    list.innerHTML = '<div class="memory-empty">还没有岗位规则。先在左侧保存一条，再对候选人发起一次全新初筛。</div>'
    return
  }
  list.innerHTML = state.memoryRules.map(rule => {
    const job = state.bootstrap.jobs.find(j => j.id === rule.jobId)
    return `<article class="memory-rule">
      <div class="memory-rule-top">
        <span class="tag tag-blue">${esc(job?.title || rule.jobId)}</span>
        <span class="tag tag-green">生效中</span>
      </div>
      <p>${esc(rule.content)}</p>
      <div class="memory-rule-meta">
        <span>${esc({ constraint: '业务约束', preference: '偏好', fact: '事实', identity: '身份', skill: '技能', project: '项目' }[rule.category] || rule.category || '记忆')} · 重要性 ${esc(rule.importance ?? '--')}</span>
        <button class="btn btn-ghost btn-sm" data-forget="${esc(rule.memoryId)}">删除</button>
      </div>
    </article>`
  }).join('')
}

function renderMemoryReceipt(screening) {
  const box = $('drawerMemory')
  if (!screening) {
    box.innerHTML = '<span class="hint">完成一次初筛后，这里会显示 AI-Server 实际注入的记忆条数。</span>'
    return
  }
  const memory = screening.memory || { injectedIds: [], stats: { total: 0 } }
  const ids = Array.isArray(memory.injectedIds) ? memory.injectedIds.map(String) : []
  const total = Number(memory.stats?.total ?? ids.length) || 0
  if (!total) {
    box.innerHTML = '<span class="hint">本轮未注入长期记忆。可先到「招聘记忆」保存一条岗位规则。</span>'
    return
  }
  const ruleCount = state.memoryRules.filter(r => ids.includes(String(r.memoryId))).length
  box.innerHTML = `<div class="memory-receipt-ok">
      <span class="tag tag-green">已注入 ${total} 条长期记忆</span>
      ${ruleCount ? `<span class="tag tag-blue">其中岗位规则 ${ruleCount} 条</span>` : ''}
    </div>
    <div class="hint">核心 ${esc(memory.stats?.core ?? 0)} 条 · 检索 ${esc(memory.stats?.retrieved ?? 0)} 条。每次初筛使用全新 threadId，本条回执证明规则已跨会话生效。</div>
    <code class="memory-ids">ids: ${esc(ids.join(', '))}</code>`
}

async function loadMemoryRules() {
  const r = await api('/api/memory/rules')
  state.memoryRules = Array.isArray(r.data) ? r.data : []
  renderMemory()
}

async function saveMemoryRule() {
  const jobId = $('memoryJob').value
  const content = $('memoryContent').value.trim()
  if (!content) return toast('请先填写一条岗位规则')
  const btn = $('memorySaveBtn')
  btn.disabled = true
  btn.textContent = '正在记住…'
  try {
    const r = await api('/api/memory/rules', { method: 'POST', body: { jobId, content } })
    state.memoryRules.unshift(r.data)
    renderMemory()
    $('memoryContent').value = ''
    $('memoryCounter').textContent = '0 / 160'
    toast(r.data.message || 'AI 已记住，之后所有初筛会话都会生效')
  } catch (err) { toast(err.message) }
  finally { btn.disabled = false; btn.textContent = '让 AI 记住' }
}

async function forgetMemoryRule(memoryId) {
  if (!confirm('删除后，这条规则将不再参与之后的初筛。确定删除吗？')) return
  try {
    await api(`/api/memory/rules/${encodeURIComponent(memoryId)}`, { method: 'DELETE' })
    state.memoryRules = state.memoryRules.filter(r => String(r.memoryId) !== String(memoryId))
    renderMemory()
    toast('已删除，下一轮初筛不再注入这条规则')
  } catch (err) { toast(err.message) }
}

function fillMemoryExample() {
  const examples = {
    'JOB-001': '学历不作为硬性条件，重点考察近 3 年工作稳定性；频繁跳槽需在风险点中明确说明。',
    'JOB-002': '必须有 B 端产品从 0 到 1 的完整落地经验；只有 C 端增长或自学大模型经验的候选人建议淘汰。',
    'JOB-003': '必须独立做过指标体系和 A/B 实验；只会 Excel 和基础 SQL 的候选人建议淘汰。'
  }
  const jobId = $('memoryJob').value
  $('memoryContent').value = examples[jobId] || '请重点考察与岗位直接相关的项目经验，并在风险点中说明证据不足之处。'
  $('memoryCounter').textContent = `${$('memoryContent').value.length} / 160`
  $('memoryContent').focus()
}

async function openCandidate(id) {
  const detail = await api(`/api/candidates/${encodeURIComponent(id)}`)
  state.selectedId = id
  $('drawerTitle').textContent = `${detail.candidate.name} · 简历初筛`
  $('drawerSub').textContent = `${detail.job?.title || ''} · ${detail.candidate.id}`
  renderDrawerCore(detail)
  $('streamBox').textContent = '准备就绪，点击「开始 AI 初筛」后会实时显示 SDK 事件。'
  $('streamHint').textContent = ''
  $('drawer').hidden = false
  document.body.classList.add('drawer-open')

  const running = detail.runs.find(r => r.status === 'running')
  if (running) subscribe(running.id)
}

function renderDrawerCore(detail) {
  const c = detail.candidate
  const s = c.screening
  renderMemoryReceipt(s)
  $('drawerCandidate').innerHTML = `
    <div class="info-grid">
      <div class="info-item"><div class="k">工作年限</div><div class="v">${esc(c.years)} 年</div></div>
      <div class="info-item"><div class="k">学历</div><div class="v">${esc(c.education)}</div></div>
      <div class="info-item"><div class="k">技能标签</div><div class="v">${esc(c.skills.join('、'))}</div></div>
      <div class="info-item"><div class="k">业务状态</div><div class="v">${statusTag(c.status)}</div></div>
    </div>
    <div class="resume-text">${esc(c.resume)}</div>`

  if (!s) {
    $('drawerResult').innerHTML = '<span class="hint">尚未初筛。点击右上角按钮开始。</span>'
  } else {
    $('drawerResult').innerHTML = `
      <div class="result-top">
        <div class="result-score">${s.score == null ? '--' : esc(s.score)}</div>
        <div>${recTag(s.recommendation)}<div class="hint">${esc(s.model || 'AI 初筛')} · ${new Date(s.screenedAt).toLocaleString('zh-CN')}</div></div>
      </div>
      <div class="hint">${esc(s.summary || '')}</div>
      ${s.strengths?.length ? '<div class="section-title" style="margin:12px 0 4px">匹配点</div><ul class="result-list">' + s.strengths.map(x => `<li>${esc(x)}</li>`).join('') + '</ul>' : ''}
      ${s.risks?.length ? '<div class="section-title" style="margin:12px 0 4px">风险点</div><ul class="result-list">' + s.risks.map(x => `<li>${esc(x)}</li>`).join('') + '</ul>' : ''}
      ${s.interviewQuestions?.length ? '<div class="section-title" style="margin:12px 0 4px">建议追问</div><ul class="result-list">' + s.interviewQuestions.map(x => `<li>${esc(x)}</li>`).join('') + '</ul>' : ''}
      ${s.parseFailed ? '<div class="hint" style="color:var(--red);margin-top:8px">AI 输出解析失败，请人工复核原始文本。</div>' : ''}`
  }

  const d = c.decision
  $('drawerDecision').innerHTML = d
    ? `<span class="tag ${d.decision === 'reject' ? 'tag-red' : d.decision === 'advance' ? 'tag-green' : 'tag-amber'}">已决策：${esc({ advance: '进入面试', hold: '待定', reject: '淘汰' }[d.decision] || d.decision)}</span>
       <span class="hint">${esc(d.operator)} · ${new Date(d.at).toLocaleString('zh-CN')}</span>
       <div class="decision-note">${esc(d.note || '无备注')}</div>`
    : `<button class="btn btn-primary btn-sm" data-decision="advance">进入面试</button>
       <button class="btn btn-ghost btn-sm" data-decision="hold">标记待定</button>
       <button class="btn btn-danger btn-sm" data-decision="reject">淘汰</button>
       <div class="decision-note">决策会写回客户系统的候选人状态，淘汰需二次确认。</div>`
}

function closeDrawer() {
  $('drawer').hidden = true
  document.body.classList.remove('drawer-open')
  if (state.es) { state.es.close(); state.es = null }
}

function appendStream(text) {
  const box = $('streamBox')
  box.textContent += text + '\n'
  box.scrollTop = box.scrollHeight
}

function subscribe(runId) {
  if (state.es) { state.es.close(); state.es = null }
  $('streamHint').textContent = `runId=${runId}`
  const es = new EventSource(`/api/runs/${encodeURIComponent(runId)}/stream`)
  state.es = es
  es.onmessage = (msg) => {
    let d
    try { d = JSON.parse(msg.data) } catch { return }
    if (d.kind === 'hello') {
      appendStream('[连接] 已订阅 SDK 事件流')
      return
    }
    if (d.kind === 'sdk') {
      const e = d.event || {}
      if (e.type === 'text') $('streamBox').textContent += (e.delta || '')
      else if (e.type === 'tool') appendStream(`[工具] ${e.name || ''} · ${e.phase || ''}`)
      else if (e.type === 'approval') appendStream(`[审批] ${e.toolName || ''} · ${e.message || ''}`)
      else if (e.type === 'sources') appendStream(`[引用] ${(e.items || []).length} 条来源`)
      else if (e.type === 'memory') appendStream(`[记忆] 注入 ${e.stats?.total || e.injectedIds?.length || 0} 条（核心 ${e.stats?.core || 0} / 检索 ${e.stats?.retrieved || 0}）`)
      else if (e.type === 'usage') appendStream(`[用量] 输入 ${e.inputTokens || 0} / 输出 ${e.outputTokens || 0}`)
      else if (e.type === 'done') appendStream(`[完成] ${e.threadId || ''}`)
      else if (e.type === 'error') appendStream(`[错误] ${e.message || e.code || ''}`)
      else appendStream(`[${e.type || 'event'}] ${JSON.stringify(e).slice(0, 200)}`)
      $('streamBox').scrollTop = $('streamBox').scrollHeight
      return
    }
    if (d.kind === 'webhook') {
      appendStream(`[Webhook] ${d.event || 'run.finished'} 已回写 deliveryId=${d.deliveryId || ''}`)
      toast('已收到 AI-Server 的 Webhook 回调')
      return
    }
    if (d.kind === 'status') {
      if (d.status === 'running') appendStream('[状态] AI 正在初筛…')
      if (d.status === 'done' || d.status === 'failed') {
        appendStream(`[状态] ${d.status === 'done' ? '初筛完成' : '初筛失败：' + (d.error || '')}`)
        es.close()
        if (state.es === es) state.es = null
        if (state.selectedId) {
          api(`/api/candidates/${encodeURIComponent(state.selectedId)}`).then(detail => {
            renderDrawerCore(detail)
            const job = detail.job
            $('drawerSub').textContent = `${job?.title || ''} · ${detail.candidate.id}`
          }).catch(() => {})
        }
        load()
        toast(d.status === 'done' ? 'AI 初筛完成，结果已落库' : 'AI 初筛失败，请查看事件流')
      }
    }
  }
  es.onerror = () => {
    appendStream('[连接] 事件流中断（服务重启或运行已结束）')
    es.close()
    if (state.es === es) state.es = null
  }
}

async function startScreen(id) {
  try {
    const r = await api('/api/screen', { method: 'POST', body: { candidateId: id } })
    await openCandidate(id)
    $('streamBox').textContent = ''
    subscribe(r.runId)
    toast('已提交 AI 初筛任务')
  } catch (err) { toast(err.message) }
}

async function batchScreen() {
  const jobId = $('jobFilter').value
  if (!jobId) return toast('请先选择一个岗位，再批量初筛')
  try {
    const r = await api('/api/screen/batch', { method: 'POST', body: { jobId } })
    toast(r.count ? `已提交 ${r.count} 个初筛任务，串行执行中` : (r.message || '没有待初筛的候选人'))
    await load()
    if (r.runIds?.length) { $('viewRuns').classList.remove('hidden'); switchView('runs') }
  } catch (err) { toast(err.message) }
}

function askDecision(decision) {
  if (!state.selectedId) return
  if (decision !== 'reject') return applyDecision(decision, '')
  state.pendingDecision = decision
  $('modalTitle').textContent = '确认淘汰候选人'
  $('modalText').textContent = `即将把 ${state.selectedId} 标记为「已淘汰」。该动作会写入业务库，请填写审批意见。`
  $('modalNote').value = ''
  $('modalMask').classList.remove('hidden')
}

async function applyDecision(decision, note) {
  try {
    await api('/api/decision', {
      method: 'POST',
      body: { candidateId: state.selectedId, decision, note, operator: '试点操作员', confirmed: decision === 'reject' }
    })
    const detail = await api(`/api/candidates/${encodeURIComponent(state.selectedId)}`)
    renderDrawerCore(detail)
    await load()
    toast('决策已写回业务系统')
  } catch (err) { toast(err.message) }
}

async function checkHealth() {
  try {
    const h = await api('/api/health')
    const badge = $('aiBadge')
    badge.textContent = h.remote.ok
      ? `AI-Server 正常 · ${h.remote.scenario || 'unknown'}`
      : `AI-Server 异常 · ${h.remote.error || 'unknown'}`
    badge.className = 'badge ' + (h.remote.ok ? 'badge-ok' : 'badge-bad')
  } catch (err) {
    const badge = $('aiBadge')
    badge.textContent = 'AI-Server 不可达'
    badge.className = 'badge badge-bad'
  }
}

async function loadIntegration() {
  const info = await api('/api/integration')
  const w = info.webhook
  const rows = [
    ['SDK 版本', `v${info.sdk.version}`],
    ['SDK 入口', info.sdk.entry],
    ['AI-Server', info.baseUrl],
    ['租户', info.tenantId],
    ['鉴权模式', info.authMode],
    ['聊天协议', info.chatTransport],
    ['Webhook', w ? `${w.id} · ${esc(w.secret)}` : '未注册'],
    ['SSO', info.sso.configured ? `已配置（iss=${esc(info.sso.issuer)}）` : '未配置（跳过）']
  ]
  $('integrationList').innerHTML = rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')
  $('mcpConfig').textContent = info.mcpConfig
}

async function loadEvents() {
  const r = await api('/api/webhook/events')
  $('webhookEvents').innerHTML = r.events.length
    ? r.events.map(e => `<div class="event-row"><span class="event-time">${new Date(e.receivedAt).toLocaleTimeString('zh-CN')}</span><span class="tag tag-blue">${esc(e.event)}</span><span>${esc(e.deliveryId || '')} · runId=${esc(e.payload?.runId || '--')} · phase=${esc(e.payload?.phase || '--')}</span></div>`).join('')
    : '<div class="hint">还没有收到回调事件</div>'
}

async function registerWebhook() {
  let token = ''
  if (!state.bootstrap?.config?.sessionTokenConfigured) {
    token = prompt('请输入 AI-Server 管理员的 session token（不是 API Key）：') || ''
    if (!token) return
  }
  try {
    const r = await api('/api/webhook/register', {
      method: 'POST',
      body: token ? { sessionToken: token.trim() } : {}
    })
    toast(`Webhook 已注册：${r.id}`)
    await loadIntegration()
  } catch (err) { toast(err.message) }
}

function switchView(view) {
  state.currentView = view
  document.querySelectorAll('.view').forEach(el => el.classList.toggle('hidden', el.id !== `view-${view}`))
  document.querySelectorAll('.nav-item').forEach(el => el.classList.toggle('active', el.dataset.view === view))
  const meta = {
    candidates: ['候选人库', '选择候选人，用 AI 完成简历初筛并回写业务状态'],
    memory: ['招聘记忆', '保存一次岗位规则，让后续每一次全新初筛会话都自动遵守'],
    runs: ['AI 运行记录', '每次初筛对应一次 AG-UI Run，可查看归一事件与用量'],
    integration: ['接入状态', 'SDK 与 AI-Server 的六条通道配置一览']
  }
  $('viewTitle').textContent = meta[view][0]
  $('viewSub').textContent = meta[view][1]
  if (view === 'integration') loadIntegration().catch(err => toast(err.message))
}

function bind() {
  document.querySelectorAll('.nav-item').forEach(btn => btn.onclick = () => switchView(btn.dataset.view))
  $('refreshBtn').onclick = () => { load().then(checkHealth).catch(err => toast(err.message)) }
  $('jobFilter').onchange = renderCandidates
  $('searchInput').oninput = renderCandidates
  $('batchBtn').onclick = batchScreen
  $('memorySaveBtn').onclick = saveMemoryRule
  $('memoryExampleBtn').onclick = fillMemoryExample
  $('memoryRefreshBtn').onclick = () => loadMemoryRules().catch(err => toast(err.message))
  $('memoryContent').oninput = () => { $('memoryCounter').textContent = `${$('memoryContent').value.length} / 160` }
  $('memoryRuleList').onclick = (e) => {
    const btn = e.target.closest('[data-forget]')
    if (btn) forgetMemoryRule(btn.dataset.forget)
  }
  $('drawerClose').onclick = closeDrawer
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !$('drawer').hidden) closeDrawer()
  })

  $('candidateRows').onclick = (e) => {
    const btn = e.target.closest('[data-screen]')
    if (btn) { e.stopPropagation(); return startScreen(btn.dataset.screen) }
    const row = e.target.closest('tr[data-id]')
    if (row) openCandidate(row.dataset.id)
  }
  $('runRows').onclick = (e) => {
    const btn = e.target.closest('[data-viewrun]')
    const id = btn?.dataset.viewrun || e.target.closest('tr[data-run]')?.dataset.run
    if (!id) return
    api(`/api/runs/${encodeURIComponent(id)}`).then(run => openCandidate(run.candidateId).then(() => subscribe(run.id))).catch(err => toast(err.message))
  }
  $('drawerDecision').onclick = (e) => {
    const btn = e.target.closest('[data-decision]')
    if (btn) askDecision(btn.dataset.decision)
  }
  $('modalCancel').onclick = () => { $('modalMask').classList.add('hidden'); state.pendingDecision = null }
  $('modalConfirm').onclick = () => {
    const note = $('modalNote').value.trim()
    if (!note) return toast('请填写审批意见')
    const decision = state.pendingDecision
    $('modalMask').classList.add('hidden')
    state.pendingDecision = null
    applyDecision(decision, note)
  }
  $('registerWebhookBtn').onclick = registerWebhook
  $('loadEventsBtn').onclick = () => loadEvents().catch(err => toast(err.message))
}

async function init() {
  bind()
  try { await load() } catch (err) { toast('加载数据失败：' + err.message) }
  const initialView = new URLSearchParams(window.location.search).get('view')
  if (['candidates', 'memory', 'runs', 'integration'].includes(initialView)) switchView(initialView)
  checkHealth()
}

init()
