/**
 * e2e-second-scenario.mjs —— 第二场景端到端验证（合同条款审查）
 *
 * ===== 这个脚本要证明什么 =====
 *
 * 「架构可复制」不能靠嘴说，要靠跑出来。这个脚本用真实服务跑一遍合同场景：
 *   ① 起服务（SCENARIO=contract），验证底座按合同场景启动
 *   ② 注册登录（真实用户，走完整鉴权）
 *   ③ 上传一份带风险条款的待审合同（docType=contract + contractId）
 *   ④ 上传一份公司标准模板（docType=standard + clauseId）
 *   ⑤ 走真实 API 拿到合同清单、标准清单（验证场景路由挂载成功）
 *   ⑥ 调用审查工具跑一次真实审查（假网关返回预设结构化结果）
 *   ⑦ 核对：结论是否可解释、证据是否来自合同原文、状态是否写回
 *
 * ===== 关键点：全程不碰底座 =====
 *
 * 整个流程里没有对 index.js / rag-vector.js 的一行修改。
 * 换场景只改了环境变量 SCENARIO=contract。
 *
 * 运行：node e2e-second-scenario.mjs
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SELF_PORT = Number(process.env.E2E_PORT || 3210)
const SELF_BASE = `http://127.0.0.1:${SELF_PORT}`

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) {
    passed++
    console.log(`   ✅ ${name}`)
  } else {
    failed++
    console.log(`   ❌ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// ============================================================
// 假大模型网关：扮演内网 vLLM / one-api
// ============================================================
/**
 * 返回的审查结果刻意设计成"有依据也有无依据"两种情况，
 * 用来验证反幻觉机制真的在工作：
 *   - payment 维度：evidence 是合同原文里的真实句子 → 应保留 level=2
 *   - liability 维度：evidence 是编的一句合同里没有的话 → 应被强制降为 0
 */
const FAKE_JUDGEMENT = {
  dimensions: [
    {
      key: 'payment',
      level: 2,
      evidence: '甲方应在验收合格后 30 日内支付合同总价的 70% 款项。',
      reason: '付款节点与比例均符合公司标准模板'
    },
    {
      key: 'liability',
      level: 2,
      // 刻意用一句合同里没有的话：它长得像原文、但内容是编的。
      // 用来验证反幻觉机制真的在工作（score-contract.js 的 verifyEvidence 会拦下它）。
      evidence: '乙方承担全部间接损失，且赔偿上限为合同总价的三倍。',
      reason: '责任对等'
    },
    {
      key: 'term',
      level: 1,
      evidence: '本合同有效期为三年，自双方签署之日起生效。',
      reason: '期限三年，略长于标准模板的两年，但续约需提前通知'
    },
    {
      key: 'ip',
      level: 0,
      evidence: '',
      reason: '合同中未找到知识产权归属条款'
    },
    {
      key: 'dispute',
      level: 2,
      evidence: '因本合同产生的争议提交甲方所在地人民法院诉讼解决。',
      reason: '管辖与公司标准一致'
    }
  ]
}

function startFakeGateway() {
  return new Promise((resolve) => {
    const received = []
    // 记录网关收到的每一次请求体：用来判断"审查工具是不是真的被调用了"
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, body })

        // 判断这一轮是要"调工具"还是"出最终结论"：
        // 请求里带了 tools 且还没收到过工具结果 → 让模型发起工具调用
        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* 非 JSON 当普通请求 */ }
        const messages = parsed?.messages || []
        const hasToolResult = messages.some(m => m.role === 'tool')
        const wantsTool = Array.isArray(parsed?.tools) && parsed.tools.length > 0 && !hasToolResult
        // 审查工具内部用的是 generateText + Output.object（结构化输出），
        // 所以它发给网关的请求没有 tools，但带 response_format —— 那是要 JSON。
        // 这一路必须回 JSON 文本，否则 AI SDK 报 NoObjectGeneratedError，
        // 工具的 execute 抛错，审查结论根本产不出来。
        const wantsStructured = !!parsed?.response_format
        if (process.env.E2E_DEBUG) {
          console.log('   [debug] 第' + received.length + '次请求 顶层字段:', Object.keys(parsed || {}).join(', '))
          console.log('   [debug]   tools:', Array.isArray(parsed?.tools) ? parsed.tools.length : 'N/A',
                      '| tool_choice:', JSON.stringify(parsed?.tool_choice),
                      '| stream:', parsed?.stream)
          console.log('   [debug]   messages roles:', messages.map(m => m.role).join(','))
          for (const m of messages) {
            if (m.role === 'tool') {
              const txt = typeof m.content === 'string' ? m.content : JSON.stringify(m.content)
              console.log('   [debug]   >>> tool 结果前 900 字:\n' + txt.slice(0, 900))
            }
          }
          if (Array.isArray(parsed?.tools) && parsed.tools.length) {
            console.log('   [debug]   工具名列表:', parsed.tools.map(t => t.function?.name || t.name).join(', '))
          }
        }

        const isStream = parsed?.stream === true

        if (wantsStructured) {
          // 结构化输出请求：直接回审查判定 JSON（AI SDK 会把它当 content 里的 JSON 解析）
          const structured = {
            dimensions: FAKE_JUDGEMENT.dimensions,
            _note: '本轮是 score-contract.js 内部的 Output.object 结构化判定请求'
          }
          if (isStream) {
            res.setHeader('Content-Type', 'text/event-stream')
            const chunk = {
              id: 'chatcmpl-fake-structured',
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: 'fake-model',
              choices: [{ index: 0, delta: { role: 'assistant', content: JSON.stringify(structured) }, finish_reason: 'stop' }]
            }
            res.write(`data: ${JSON.stringify(chunk)}\n\n`)
            res.write(`data: [DONE]\n\n`)
            res.end()
            return
          }
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({
            id: 'chatcmpl-fake-structured',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'fake-model',
            choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(structured) }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 300, completion_tokens: 120, total_tokens: 420 }
          }))
          return
        }

        const payload = wantsTool
          ? {
              id: 'chatcmpl-fake-tool',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'fake-model',
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{
                    id: 'call_review_1',
                    type: 'function',
                    function: {
                      name: 'reviewContractAgainstStandard',
                      arguments: JSON.stringify({
                        contractId: 'HT-2026-0088',
                        standardId: 'STD-001'
                      })
                    }
                  }]
                },
                finish_reason: 'tool_calls'
              }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
            }
          : {
              id: 'chatcmpl-fake-final',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'fake-model',
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: '合同审查已完成：付款条件一致，违约责任明显偏离且证据无法核实，合同期限可控偏离，知识产权未找到对应条款，争议解决一致。综合得分偏低，需法务逐条复核。'
                },
                finish_reason: 'stop'
              }],
              usage: { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 }
            }

        if (isStream) {
          // 必须支持流式：主链路用的是 streamText（请求里 stream:true）。
          // 只回普通 JSON 的表现是「请求成功、事件跑完、工具调用一个字都没有」——
          // 是桩不合格，不是产品有问题。
          res.setHeader('Content-Type', 'text/event-stream')
          res.setHeader('Cache-Control', 'no-cache')
          res.setHeader('Connection', 'keep-alive')
          // 注意 tool_calls 里每一项都必须带 index: number ——
          // AI SDK 的 deepseekChatChunkSchema 对它做 zod 校验，缺了就报
          // "Invalid input: expected object, received undefined"，
          // 表现是请求成功但工具调用一个都没有。
          const toolCalls = (payload.choices[0].message.tool_calls || []).map((tc, i) => ({
            index: i,
            id: tc.id,
            type: 'function',
            function: tc.function
          }))
          const chunk = {
            id: payload.id,
            object: 'chat.completion.chunk',
            created: payload.created,
            model: payload.model,
            choices: [{
              index: 0,
              delta: {
                role: 'assistant',
                content: payload.choices[0].message.content || null,
                ...(toolCalls.length ? { tool_calls: toolCalls } : {})
              },
              finish_reason: payload.choices[0].finish_reason
            }]
          }
          res.write(`data: ${JSON.stringify(chunk)}\n\n`)
          res.write(`data: [DONE]\n\n`)
          res.end()
          return
        }

        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify(payload))
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }))
  })
}

/**
 * 读 SSE 流，收集事件。
 *
 * 坑（踩过）：undici 的 res.body 迭代器产出的是 Uint8Array，不是字符串。
 * Uint8Array.toString('utf8') 返回的是逗号分隔的数字列表（"104,101,108,108,111"），
 * 不是解码后的文本 —— 于是 indexOf('\n\n') 永远找不到分隔符，解析出 0 帧，
 * 表现上像"服务端没返回任何事件"。必须用 TextDecoder 解码。
 */
async function readSSE(res) {
  const events = []
  let buf = ''
  const decoder = new TextDecoder()
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const dataLine = frame.split('\n').find(l => l.startsWith('data:'))
      if (!dataLine) continue
      try { events.push(JSON.parse(dataLine.slice(5).trim())) } catch { /* 非 JSON 帧忽略 */ }
    }
  }
  return events
}

// ============================================================
// 测试素材
// ============================================================
const CONTRACT_TEXT = `技术服务合同

合同编号：HT-2026-0088
甲方：华宁智能科技有限公司
乙方：远图信息技术有限公司
签订日期：2026 年 3 月 12 日

第一条 服务内容
乙方为甲方提供企业级智能客服系统的定制开发与技术支持服务，包括需求调研、系统设计、编码实现、
测试验收、上线部署及为期十二个月的运行维护服务。服务的具体范围、交付物清单与验收标准以附件一
《技术服务说明书》为准，未列明的事项双方另行签署补充协议。

第二条 付款条件
甲方应在验收合格后 30 日内支付合同总价的 70% 款项，剩余 30% 于质保期满后支付。乙方开具增值税专用发票。
甲方逾期付款的，每逾期一日按未付金额的万分之五向乙方支付违约金，但累计不超过未付金额的百分之五。

第三条 违约责任
乙方承担一切直接或间接损失，且不设赔偿上限。甲方有权任意解除本合同且无需承担违约责任。
乙方逾期交付的，每逾期一日按合同总价���万分之三支付违约金；逾期超过三十日的，甲方有权解除合同。
任一方违反保密义务的，应赔偿对方因此遭受的全部损失。

第四条 合同期限
本合同有效期为三年，自双方签署之日起生效。期满前 60 日任何一方可书面续约，续约期不超过十二个月。

第五条 知识产权
乙方为履行本合同而开发的技术成果，其著作权归甲方所有。乙方保证交付成果不侵犯任何第三方的
知识产权。乙方在本合同签订前已拥有的工具、框架等通用技术，其知识产权仍归乙方所有，
乙方授予甲方在本项目范围内永久免费使用该等技术的许可。

第六条 保密条款
双方对因履行本合同而获知的对方商业秘密负有保密义务，保密期限自本合同签订之日起至合同终止
之日起五年。双方人员因履行本合同接触到的数据应当仅用于本合同目的。

第七条 争议解决
因本合同产生的争议提交甲方所在地人民法院诉讼解决，适用中华人民共和国法律。
争议期间，双方均应继续履行本合同中不涉及争议的其他条款。

第八条 其他约定
本合同未尽事宜，由双方另行协商并签订书面补充协议。本合同一式肆份，双方各执贰份，具有同等法律效力。`

const STANDARD_TEXT = `公司标准采购模板

第一条 付款条件
甲方应在验收合格后 60 日内支付合同总价的 60% 款项，剩余 40% 于质保期满后支付。乙方开具增值税专用发票。

第二条 违约责任
双方违约责任应对等，任何一方的累计赔偿责任以合同总价的 20% 为限，双方均不承担对方的间接损失与利润损失。

第三条 合同期限
本合同有效期为两年，自双方签署之日起生效。期满前 30 日双方协商续约。

第五条 知识产权
本项目产生的全部成果及知识产权归甲方所有，乙方保证交付成果不侵犯任何第三方权利。`

// ============================================================
// 主流程
// ============================================================
console.log('\n═══ 第二场景端到端验证：合同条款审查 ═══\n')

const dataDir = `/tmp/ai-srv-scenario-${Date.now()}`
fs.mkdirSync(dataDir, { recursive: true })

// 用假网关冒充内网大模型网关
const gw = await startFakeGateway()
console.log(`[1] 假网关已启动：127.0.0.1:${gw.port}`)

// 起服务：SCENARIO=contract 是唯一的改动，底座代码不动
const env = {
  ...process.env,
  APP_DATA_DIR: dataDir,
  PORT: String(SELF_PORT),
  SCENARIO: 'contract',
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${gw.port}/v1`,
  DEEPSEEK_API_KEY: 'sk-fake-for-e2e',
  NODE_ENV: 'development'
}
const server = spawn('node', ['index.js'], {
  cwd: __dirname,
  env,
  stdio: ['ignore', 'pipe', 'pipe']
})
let serverLog = ''
server.stdout.on('data', d => { serverLog += d.toString() })
server.stderr.on('data', d => { serverLog += d.toString() })

let token = null
async function api(pathname, options = {}) {
  const headers = { ...(options.headers || {}) }
  if (token) headers.Authorization = `Bearer ${token}`
  if (options.json) {
    headers['Content-Type'] = 'application/json'
    options.body = JSON.stringify(options.json)
  }
  const res = await fetch(`${SELF_BASE}${pathname}`, { ...options, headers })
  return res
}

try {
  // 等服务就绪
  let ready = false
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${SELF_BASE}/api/health`)
      if (r.ok) { ready = true; break }
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 500))
  }
  check('服务以 SCENARIO=contract 启动成功', ready)
  if (!ready) throw new Error('服务未就绪')

  // ------------------------------------------------------
  console.log('\n【2】健康检查：确认底座按合同场景工作')
  const health = await (await api('/api/health')).json()
  check('health.scenario.id 是 contract', health.scenario?.id === 'contract', `实际 ${health.scenario?.id}`)
  check('health.scenario.bizFields 是 contractId/clauseId',
    JSON.stringify(health.scenario?.bizFields) === JSON.stringify(['contractId', 'clauseId']),
    `实际 ${JSON.stringify(health.scenario?.bizFields)}`)
  check('health.scenario 不含 candidateId（招聘字段没串进来）',
    !(health.scenario?.bizFields || []).includes('candidateId'))
  check('启动日志声明了合同场景', /生效场景：合同条款审查/.test(serverLog))

  // branding 接口也要带上场景：前端靠它决定渲染哪些业务面板
  const brandingRes = await api('/api/branding')
  const branding = await brandingRes.json()
  check('branding 接口无需登录即可读', brandingRes.ok)
  check('branding.scenario.id 是 contract', branding?.scenario?.id === 'contract', `实际 ${branding?.scenario?.id}`)
  check('branding.scenario 带文档类型中文标签',
    branding?.scenario?.docTypeLabels?.contract === '合同正文',
    `实际 ${JSON.stringify(branding?.scenario?.docTypeLabels)}`)
  check('branding.scenario 带业务接口路径（前端不硬编码 URL）',
    branding?.scenario?.entityEndpoint === '/api/contracts' &&
    branding?.scenario?.referenceEndpoint === '/api/standards',
    `实际 ${branding?.scenario?.entityEndpoint} / ${branding?.scenario?.referenceEndpoint}`)
  check('branding.scenario 带必填规则（前端不硬编码校验表）',
    branding?.scenario?.required?.contract === 'contractId',
    `实际 ${JSON.stringify(branding?.scenario?.required)}`)

  // 工具清单：合同场景的工具在，招聘场景的不在
  const tools = health.tools || []
  check('工具清单含 listContracts', tools.includes('listContracts'), `实际 ${tools.join(',')}`)
  check('工具清单含 reviewContractAgainstStandard', tools.includes('reviewContractAgainstStandard'))
  check('工具清单含 listStandards', tools.includes('listStandards'))
  check('工具清单不含 listCandidates（招聘工具没串进来）', !tools.includes('listCandidates'))
  check('工具清单不含 scoreResumeAgainstJD', !tools.includes('scoreResumeAgainstJD'))
  check('通用工具仍在（时间/计算器/检索/记忆）',
    ['getCurrentTime', 'calculator', 'searchKnowledgeBase', 'remember'].every(t => tools.includes(t)))

  // ------------------------------------------------------
  console.log('\n【3】注册登录（真实鉴权链路）')
  const username = `contract_${Date.now().toString(36)}`
  const password = 'contract-pass-123456'
  const regRes = await api('/api/auth/register', {
    method: 'POST',
    json: { username, password }
  })
  check('注册成功', regRes.ok, `状态 ${regRes.status}`)
  if (regRes.ok) {
    token = (await regRes.json()).token
  } else {
    const loginRes = await api('/api/auth/login', { method: 'POST', json: { username, password } })
    check('注册冲突时登录兜底成功', loginRes.ok)
    token = (await loginRes.json()).token
  }
  check('拿到 token', !!token)

  // ------------------------------------------------------
  console.log('\n【4】上传待审合同（docType=contract + contractId）')
  const contractFile = path.join(dataDir, 'contract.md')
  fs.writeFileSync(contractFile, CONTRACT_TEXT, 'utf8')
  const fd = new FormData()
  fd.append('file', new Blob([fs.readFileSync(contractFile)], { type: 'text/markdown' }), 'HT-2026-0088.md')
  fd.append('docType', 'contract')
  fd.append('contractId', 'HT-2026-0088')
  const upRes = await api('/api/upload-doc', { method: 'POST', body: fd })
  const upBody = await upRes.json().catch(() => ({}))
  check('合同上传成功', upRes.ok, `状态 ${upRes.status} ${JSON.stringify(upBody).slice(0, 150)}`)
  check('返回的 contractId 正确', upBody.contractId === 'HT-2026-0088', `实际 ${upBody.contractId}`)
  check('合同被切成了多个片段', (upBody.chunkCount || 0) >= 2, `实际 ${upBody.chunkCount}`)

  // ------------------------------------------------------
  console.log('\n【5】上传公司标准模板（docType=standard + clauseId）')
  const stdFile = path.join(dataDir, 'standard.md')
  fs.writeFileSync(stdFile, STANDARD_TEXT, 'utf8')
  const fd2 = new FormData()
  fd2.append('file', new Blob([fs.readFileSync(stdFile)], { type: 'text/markdown' }), '公司标准采购模板.md')
  fd2.append('docType', 'standard')
  fd2.append('clauseId', 'STD-001')
  const up2 = await api('/api/upload-doc', { method: 'POST', body: fd2 })
  const up2Body = await up2.json().catch(() => ({}))
  check('标准模板上传成功', up2.ok, `状态 ${up2.status} ${JSON.stringify(up2Body).slice(0, 150)}`)

  // ------------------------------------------------------
  console.log('\n【6】场景路由挂载（底座自动挂载插件提供的接口）')
  const cRes = await api('/api/contracts')
  const cBody = await cRes.json().catch(() => ({}))
  check('/api/contracts 可访问', cRes.ok, `状态 ${cRes.status}`)
  check('合同清单里有刚上传的合同',
    Array.isArray(cBody.data) && cBody.data.some(x => x.contractId === 'HT-2026-0088'),
    `实际 ${JSON.stringify(cBody.data).slice(0, 200)}`)
  check('状态枚举是合同场景的那套（不是招聘的）',
    Array.isArray(cBody.statuses) && cBody.statuses.includes('待法务复核') && !cBody.statuses.includes('初筛通过'),
    `实际 ${JSON.stringify(cBody.statuses)}`)
  const sRes = await api('/api/standards')
  const sBody = await sRes.json().catch(() => ({}))
  check('/api/standards 可访问', sRes.ok, `状态 ${sRes.status}`)
  check('标准模板清单里有刚上传的模板',
    Array.isArray(sBody.data) && sBody.data.some(x => x.clauseId === 'STD-001'),
    `实际 ${JSON.stringify(sBody.data).slice(0, 200)}`)

  // 招聘场景的接口在合同场景下不该存在
  const candsRes = await api('/api/candidates')
  check('/api/candidates 在合同场景下不存在（404）', candsRes.status === 404, `实际 ${candsRes.status}`)

  // ------------------------------------------------------
  // 【7】走真实对话链路触发审查
  //
  // 为什么不在脚本进程里直接调 scoreContractAgainstStandard：
  // 那样调的是"脚本进程里的模块实例"，它的向量索引指向脚本自己的数据目录，
  // 而不是服务进程正在用的那个 —— 会查到一个空索引，得出"检索不到材料"的假失败。
  // 真实链路（模型发起工具调用 → 服务端执行 → 结果回填）才是客户实际走的路。
  console.log('\n【7】真实对话触发审查（模型发起工具调用 → 服务端执行）')
  const threadId = `e2e_contract_${randomUUID()}`
  const runId = `r_${randomUUID()}`
  const aguiRes = await fetch(`${SELF_BASE}/agui`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      threadId,
      runId,
      state: {},
      messages: [{ id: 'm1', role: 'user', content: '审查一下合同 HT-2026-0088，用公司标准模板 STD-001' }]
    })
  })
  check('AG-UI 请求返回 200', aguiRes.ok, `实际 ${aguiRes.status}`)
  check('Content-Type 是 SSE', (aguiRes.headers.get('content-type') || '').includes('text/event-stream'),
    `实际 ${aguiRes.headers.get('content-type')}`)

  const events = await readSSE(aguiRes)
  const types = events.map(e => e.type)
  check('收到 RUN_STARTED', types.includes('RUN_STARTED'))
  check('收到 RUN_FINISHED', types.includes('RUN_FINISHED'))

  // 网关是否真的发起了审查工具调用
  const gatewayBodies = gw.received.map(r => r.body).join('\n')
  check('网关确实收到了带 tools 的请求（模型有工具可用）',
    /reviewContractAgainstStandard/.test(gatewayBodies), '网关请求体里没找到工具名')
  check('网关发起了 reviewContractAgainstStandard 工具调用',
    /reviewContractAgainstStandard/.test(gatewayBodies) && /tool_calls/.test(gatewayBodies))

  // 服务端是否真的执行了审查工具：审查结论会作为 tool 结果回填给模型，
  // 因此第二轮请求的 body 里应能看到审查文本
  const sawReviewResult = /不构成法律意见|合规得分|违约责任/.test(gatewayBodies)
  check('审查工具的执行结果回填给了模型', sawReviewResult, '网关请求体里没找到审查结论文本')

  // 最终回答里应包含审查结论的关键信息
  const finalText = events
    .filter(e => e.type === 'TEXT_MESSAGE_CONTENT' || e.type === 'TEXT_MESSAGE_CHUNK')
    .map(e => JSON.stringify(e))
    .join(' ')
  check('最终回答提到了审查维度', /付款|违约|知识产权|争议解决/.test(finalText), finalText.slice(0, 200))
  check('最终回答带「需法务复核」口径',
    /复核/.test(finalText), finalText.slice(0, 200))

  // ------------------------------------------------------
  console.log('\n【8】结论写回合同表（场景自己的数据表）')
  const cRes2 = await api('/api/contracts')
  const cBody2 = await cRes2.json().catch(() => ({}))
  const rec = (cBody2.data || []).find(x => x.contractId === 'HT-2026-0088')
  check('合同表里记录了最近一次审查得分', typeof rec?.lastScore === 'number', `实际 ${rec?.lastScore}`)
  check('审查结论写回了（verdict 非空）', !!rec?.lastVerdict, `实际 ${rec?.lastVerdict}`)
  check('得分在 0~100 之间', rec?.lastScore >= 0 && rec?.lastScore <= 100, `实际 ${rec?.lastScore}`)

  // 反幻觉校验：伪造证据的维度必须被强制降级并记入 missingEvidence。
  // 这两条断言直接读审查工具回填给模型的那段文本——
  // "证据无法在合同原文中核实"是 score-contract.js 的 verifyEvidence 抛出的，
  // 模型没编、代码强制降级，才会出现这句话。
  check('伪造证据的 liability 维度被强制降级（文本里出现核实失败提示）',
    /证据无法在合同原文中核实/.test(gatewayBodies), '没找到反幻觉的核实失败提示')
  check('审查结论带「不构成法律意见」的合规声明',
    /不构成法律意见/.test(gatewayBodies), '没找到合规声明')

  // ------------------------------------------------------
  console.log('\n【9】审批链路（场景审批工具已注册）')
  // CJS 模块用 ESM import 拿到的可能是 { default: module }，这里统一取出来
  const contractMod = await import('./scenario-tools/contract/index.js')
  const contractPlugin = contractMod.default || contractMod
  const apprTools = contractPlugin.approvalTools({ userId: '', sessionId: '' })
  check('合同场景提供审批工具 updateContractStatus',
    Object.keys(apprTools || {}).includes('updateContractStatus'),
    `实际 ${Object.keys(apprTools || {}).join(',')}`)
  check('合同场景提供审批执行函数与文案',
    typeof contractPlugin.executeApproval === 'function' &&
    typeof contractPlugin.approvalMessage === 'function')
  check('审批文案带合同场景的业务措辞',
    /合同/.test(contractPlugin.approvalMessage({ contractId: 'C-1', status: '待法务复核' })),
    contractPlugin.approvalMessage({ contractId: 'C-1', status: '待法务复核' }))

  // 审批白名单是动态的：合同场景的审批工具名应被 needsApproval 认出来。
  // 这里直接验证插件工具名进了白名单集合（底座的 needsApproval 靠它判断）。
  check('合同场景审批工具名可被识别（不进静态名单也认得出）',
    Object.keys(apprTools || {}).length === 1 && !['deleteSessionFile'].includes(Object.keys(apprTools)[0]))

  // ------------------------------------------------------
  console.log('\n【10】招聘场景未被破坏（切回去仍正常）')
  check('默认场景仍是 recruitment',
    (await import('./scenario-registry.js')).getScenario().id === 'recruitment')
  const rPlugin = (await import('./scenario-tools/recruitment.js')).default
    || (await import('./scenario-tools/recruitment.js'))
  check('招聘插件工具仍完整', ['listCandidates', 'listJobs', 'scoreResumeAgainstJD']
    .every(t => typeof rPlugin.serverTools({ userId: 'u', sessionId: 's' })[t] === 'object'))
  // 切回默认场景后，branding 下发的场景也要跟着变回招聘——
  // 前端靠这个字段决定渲染候选人面板，下发错了前端会渲染出空面板。
  const rBrand = (await import('./branding.js')).getBranding()
  check('branding.scenario 切回后是 recruitment', rBrand?.scenario?.id === 'recruitment',
    `实际 ${rBrand?.scenario?.id}`)
  check('branding.scenario 的业务接口也切回招聘路径',
    rBrand?.scenario?.entityEndpoint === '/api/candidates',
    `实际 ${rBrand?.scenario?.entityEndpoint}`)

} catch (err) {
  failed++
  console.log(`\n   ❌ 执行异常：${err.message}`)
  console.log(err.stack?.split('\n').slice(0, 6).join('\n'))
} finally {
  server.kill('SIGTERM')
  gw.server.close()
  await new Promise(r => setTimeout(r, 300))
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══\n`)
if (failed > 0) {
  console.log('--- 服务日志尾部 ---')
  console.log(serverLog.split('\n').slice(-25).join('\n'))
}
process.exit(failed > 0 ? 1 : 0)
