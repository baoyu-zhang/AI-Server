/**
 * fallback_eval.js —— 上下文裁剪降级的 A/B 评测（Phase 3）
 *
 * ===== 测的是什么 =====
 * 「降级」在这里指**上下文超限时的裁剪策略**，不是换模型：
 *   baseline = 旧的一级 shift（从头一条条删）
 *   candidate = 新的四级优先级（P0 锚点 → P3 可选 system → P2 低分 RAG → P1 老历史）
 *
 * 为什么用 32 条行为 Golden Set 而不是新造一批题：
 *   这套用例本来就把「哪些行为不能退化」固化好了（图片挂载、计划状态机、记忆分层/衰减）。
 *   每条用例的 id + name 就是一句"用户说过的关键规则"。把它放在会话开头，
 *   后面塞两段低相关度 RAG 结果当填充，最后追问这条规则——
 *   这正是 2026-11-30 事故的形状：早期的硬事实在最前面，被一级 shift 整段切掉，
 *   模型不是撒谎，是真没看见。
 *
 * 指标：factRetention = 裁剪后仍包含该条规则 id 的用例数 / 32。
 *   旧版预期接近 0（事实在队头，必被删）；新版预期接近 100%（RAG 先走，事实留下）。
 *   这是"裁剪策略有没有变好"的直接证据，比"token 少了多少"有意义得多。
 *
 * 纯离线：不调模型、不联网、不读数据库，毫秒级跑完。
 * 用法：node eval/fallback_eval.js [tag]   → eval/results/fallback-<tag>.json
 */
const fs = require('node:fs')
const path = require('node:path')
const golden = require('./behavior-golden.json')
const { trimMessages, countMessagesToken } = require('../chat-core')

const RESULTS_DIR = path.join(__dirname, 'results')

/** 旧版一级 shift 的逐字复刻，只用于 A/B 对照，生产代码里已不存在 */
function legacyTrim(messages, maxTokenLimit) {
  const msgList = structuredClone(messages)
  let isTrimmed = false
  while (countMessagesToken(msgList) > maxTokenLimit && msgList.length > 10) {
    msgList.shift()
    isTrimmed = true
    while (msgList.length && msgList[0]?.role === 'tool') msgList.shift()
  }
  return { trimmedMessages: msgList, isTrimmed, droppedCount: messages.length - msgList.length }
}

/** 把一条 Golden 用例包装成"早期规则 + 低分 RAG 填充 + 追问"的事故形态会话 */
function buildConversation(item) {
  const filler = `【片段1】相关度：0.050\n来源：${item.id}.pdf\n${'知识库片段内容，与当前问题无关。'.repeat(24)}`
  return [
    { role: 'user', content: `规则 ${item.id}：${item.name}。请记住这条规则。` }, // 0：关键事实
    { role: 'assistant', content: `已记住 ${item.id}。` },
    { role: 'assistant', content: '检索知识库', toolCalls: [{ id: 'rag-a' }] },
    { role: 'tool', toolCallId: 'rag-a', content: filler }, // 3：P2 低分
    { role: 'assistant', content: '再次检索', toolCalls: [{ id: 'rag-b' }] },
    { role: 'tool', toolCallId: 'rag-b', content: filler }, // 5：P2 低分
    { role: 'user', content: '第一轮' },
    { role: 'assistant', content: '回答一' },
    { role: 'user', content: '第二轮' },
    { role: 'assistant', content: '回答二' },
    { role: 'user', content: '第三轮' },
    { role: 'assistant', content: '回答三' },
    { role: 'user', content: '第四轮' },
    { role: 'assistant', content: '回答四' },
    { role: 'user', content: `刚才的规则 ${item.id} 是什么？` }
  ]
}

/** 事实还在吗：按 id 精确找，不用 name 模糊匹配（名字里可能有标点变化） */
function retainsFact(trimmed, item) {
  return trimmed.some(m => String(m.content || '').includes(`规则 ${item.id}：`))
}

function runEval(tag) {
  const cases = Array.isArray(golden.cases) ? golden.cases : []
  const rows = []
  for (const item of cases) {
    const messages = buildConversation(item)
    // 预算按本条总 token 的 60%：足以触发裁剪，又不至于删到只剩 10 条的硬下限
    const budget = Math.round(countMessagesToken(messages) * 0.6)
    const oldResult = legacyTrim(messages, budget)
    const newResult = trimMessages(messages, budget)
    rows.push({
      id: item.id,
      group: item.group,
      name: item.name,
      budget,
      baselineRetained: retainsFact(oldResult.trimmedMessages, item),
      candidateRetained: retainsFact(newResult.trimmedMessages, item),
      baselineDropped: oldResult.droppedCount,
      candidateDropped: newResult.droppedCount,
      droppedByTier: newResult.droppedByTier
    })
  }
  const base = rows.filter(r => r.baselineRetained).length
  const cand = rows.filter(r => r.candidateRetained).length
  const report = {
    tag,
    createdAt: new Date().toISOString(),
    dataset: {
      name: golden._meta?.name || '应用行为 Golden Set',
      version: golden._meta?.version || '1.0.0',
      cases: cases.length,
      purpose: '上下文裁剪降级前后：早期硬事实是否还在'
    },
    metric: 'factRetention（裁剪后仍含该用例 id 规则的比例）',
    summary: {
      total: rows.length,
      baselineHits: base,
      candidateHits: cand,
      baselineRate: rows.length ? Number((base / rows.length * 100).toFixed(1)) : 0,
      candidateRate: rows.length ? Number((cand / rows.length * 100).toFixed(1)) : 0,
      delta: rows.length ? Number(((cand - base) / rows.length * 100).toFixed(1)) : 0
    },
    cases: rows
  }
  return report
}

function save(report, tag) {
  fs.mkdirSync(RESULTS_DIR, { recursive: true })
  const file = path.join(RESULTS_DIR, `fallback-${tag}.json`)
  fs.writeFileSync(file, JSON.stringify(report, null, 2))
  return file
}

function main() {
  const tag = process.argv.slice(2).find(a => !a.startsWith('-')) || 'latest'
  const report = runEval(tag)
  const file = save(report, tag)
  console.log(`裁剪降级 A/B：${report.dataset.name} v${report.dataset.version}`)
  console.log(`用例 ${report.summary.total} 条，指标 = ${report.metric}`)
  console.log('-'.repeat(70))
  console.log(`旧一级 shift  事实保留 ${report.summary.baselineHits}/${report.summary.total}  ${report.summary.baselineRate}%`)
  console.log(`新四级优先级  事实保留 ${report.summary.candidateHits}/${report.summary.total}  ${report.summary.candidateRate}%`)
  console.log(`提升          ${report.summary.delta >= 0 ? '+' : ''}${report.summary.delta} 个百分点`)
  console.log(`结果：${file}`)
  return report
}

if (require.main === module) main()
module.exports = { runEval, save, legacyTrim, buildConversation, retainsFact }
