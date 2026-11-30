/**
 * test-context-trim.cjs —— 「会话开头被裁掉，模型一本正经否认自己说过的话」事故回归
 *
 * 事故（2026-11-30 实锤，5 轮真实对话落库证据）：
 *   用户第 1 轮问 1+1，模型调 calculator 得「计算结果：1 + 1 = 2」并回答正确；
 *   第 4 轮追问「之前的计算结果是什么」，模型回答「没做过任何计算」，
 *   第 5 轮甚至「核对」出 calculator 从没被调用过——自信地编造了对历史的总结。
 *   落库证据：thread_runs 里每轮 input 都完整带着 calculator 的 tool 消息，
 *   服务端 aguiToChatMessages 转换也不丢。真正根因在裁剪层：
 *   客户机环境（离线包 .env.example 没带 MAX_CONTEXT_TOKENS）回退到代码默认 1000，
 *   而带简历 RAG 的会话输入实测 4159 token → trimMessages 从头裁剪，
 *   1+1 交换恰好排在最前被整段切掉，孤立的 tool 结果也被连带删除。
 *   模型收到的上下文里真的没有那次计算 → 「如实」否认。
 *
 * 本文件修两层：
 *   ① 代码默认值：MAX_CONTEXT_TOKENS 默认 1000 → 6000（dev .env 覆盖过但没进交付模板）；
 *   ② 裁剪行为本身：成对性（assistant tool-call 与 tool 结果要么都在要么都不在）、
 *      最近一条 user 提问永不丢、新默认下事故形态的历史（≈4200 token）不触发裁剪。
 *
 * 本文件不需要数据库与网络：纯 trimMessages 单测 + 源码断言。
 */
const fs = require('node:fs')
const path = require('node:path')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// 注意：必须在改 MAX_CONTEXT_TOKENS 之前 require，否则测的是 env 而不是默认值。
// server/.env 里 MAX_CONTEXT_TOKENS=6000 会经 dotenv 注入，这里显式删掉，
// 让 chat-core 走「env 缺失 → 代码默认值」的真实生产路径。
delete process.env.MAX_CONTEXT_TOKENS
const core = require('./chat-core')
const { trimMessages, countMessagesToken } = core

console.log('【1】代码默认值：MAX_CONTEXT_TOKENS 必须 ≥ 6000（事故根因是默认 1000）')
check('env 缺失时代码默认值 ≥ 6000', Number(core.MAX_CONTEXT_TOKENS) >= 6000,
  `实际默认值：${core.MAX_CONTEXT_TOKENS}`)
const src = fs.readFileSync(path.join(__dirname, 'chat-core.js'), 'utf8')
check('源码里不再存在 1000 这个旧默认值', !/\|\|\s*1000\b/.test(src.split('MAX_CONTEXT_TOKENS =')[1]?.split('\n')[0] || ''),
  'chat-core.js 的 MAX_CONTEXT_TOKENS 行仍含 || 1000')

console.log('【2】事故形态复刻：13 条 ≈4200 token 历史，calculator 交换在最前')
// 按 run4 落库输入 1:1 造结构：1+1 交换 + 查时间交换 + 长简历 RAG 交换 + 追问
const filler = '候选人简历原文，个人资料姓名性别籍贯学历工作经验，精通 HTML5 CSS3，'
  .repeat(60) // ≈2800 token 的「简历正文」，模拟 RAG 检索结果混进历史
const incidentMessages = [
  { role: 'user', content: '你好' },
  { role: 'user', content: '1+1=' },
  { role: 'assistant', content: '你好！1 + 1 = 2 😊', toolCalls: [{ id: 'call_calc_1' }] },
  { role: 'tool', toolCallId: 'call_calc_1', content: '计算结果：1 + 1 = 2' },
  { role: 'user', content: '你好今天周几' },
  { role: 'assistant', content: '今天是 2026 年 11 月 30 日，星期一', toolCalls: [{ id: 'call_time_1' }] },
  { role: 'tool', toolCallId: 'call_time_1', content: '2026/11/30 11:25:33' },
  { role: 'user', content: '张宝玉符合录用吗' },
  { role: 'assistant', content: `简历画像：${filler}`, toolCalls: [{ id: 'call_search_1' }] },
  { role: 'tool', toolCallId: 'call_search_1', content: `【片段1】${filler}` },
  { role: 'user', content: '之前的计算结果是什么' },
]
const tokenCount = countMessagesToken(incidentMessages)
check('复刻历史的估算 token 在事故量级（3000~6000）', tokenCount > 3000 && tokenCount < 6000,
  `实际：${tokenCount}`)

console.log('【3】新默认 6000 下：事故形态的历史不触发裁剪（1+1 必须留在上下文里）')
const withNewDefault = trimMessages(incidentMessages)
check('isTrimmed = false', withNewDefault.isTrimmed === false,
  `token=${tokenCount} 被裁成 ${withNewDefault.trimmedMessages.length} 条`)
check('calculator 的 tool 结果仍在', withNewDefault.trimmedMessages.some(
  m => m.role === 'tool' && String(m.content ?? '').includes('1 + 1 = 2')))
check('模型自己的「1 + 1 = 2」回答仍在', withNewDefault.trimmedMessages.some(
  m => m.role === 'assistant' && String(m.content ?? '').includes('1 + 1 = 2')))

console.log('【4】小上限强制裁剪时的行为契约（防止下一次事故换了形态）')
const trimmed = trimMessages(incidentMessages, 1000)
check('确实触发裁剪', trimmed.isTrimmed === true)
check('最近一条 user 提问永不丢', trimmed.trimmedMessages.at(-1)?.role === 'user' &&
  String(trimmed.trimmedMessages.at(-1)?.content).includes('之前的计算结果'))
// 成对性：tool 结果的 toolCallId 必须能在前面某条 assistant 的 toolCalls 里找到配对
const assistantCallIds = new Set()
for (const m of trimmed.trimmedMessages) {
  if (m.role === 'assistant' && Array.isArray(m.toolCalls)) {
    for (const c of m.toolCalls) assistantCallIds.add(c.id)
  }
}
const orphanTools = trimmed.trimmedMessages.filter(
  m => m.role === 'tool' && !assistantCallIds.has(m.toolCallId))
check('裁剪后没有孤立 tool 结果（配对成对保留或成对丢弃）', orphanTools.length === 0,
  `孤立 tool：${orphanTools.map(m => m.toolCallId).join(', ')}`)
check('入参不被修改（structuredClone 承诺）', incidentMessages.length === 11)

console.log(`\n结果：${passed} 通过 / ${failed} 失败`)
process.exit(failed ? 1 : 0)
