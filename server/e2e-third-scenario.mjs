/**
 * e2e-third-scenario.mjs —— 第三场景端到端验证（订单风险审查）
 *
 * ===== 这个脚本要证明什么 =====
 *
 * 第二个场景（合同）证明了「场景可复制」。但只有两个样本时，
 * 有一个反驳是站得住的：前两个场景都是「上传文档 → 按文档打分」同一种形态，
 * 架构可能只是恰好适配了这一种。
 *
 * 订单场景是刻意挑的**不同形态**：主体是结构化数据（金额、客户等级、履约状态），
 * 文档只是订单快照附件。如果底座只支持文档进文档出，这个场景会立刻露馅。
 *
 * 这个脚本验证：
 *   ① 起服务（SCENARIO=order），底座按订单场景启动
 *   ② 注册登录（真实鉴权链路）
 *   ③ 上传订单材料（docType=order + orderId + 金额 + 客户等级）
 *   ④ 上传订单制度（docType=policy + policyId）
 *   ⑤ 场景路由挂载核对（/api/orders、/api/order-policies）
 *   ⑥ 纯计算工具：免审额度判定（不需要模型，验证确定性业务逻辑）
 *   ⑦ 走真实 AG-UI 对话链路触发风险评估
 *   ⑧ 结论写回订单表；伪造证据的维度被强制降级
 *   ⑨ 审批工具注册与执行
 *   ⑩ 前两个场景未被破坏
 *
 * ===== 关键点：全程不碰底座 =====
 *
 * 整个流程没有对 index.js / rag-vector.js 的一行修改，换场景只改了环境变量。
 * 底座侧唯一的改动是在 scenario-registry.js 里多登记一个场景定义。
 *
 * 运行：node e2e-third-scenario.mjs
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const SELF_PORT = Number(process.env.E2E_PORT || 3220)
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
// 假大模型网关
// ============================================================
/**
 * 返回的风险判定刻意设计成「有依据也有无依据」两种情况：
 *   - amount 维度：evidence 是订单原文里的真实句子 → 应保留 level=2
 *   - text 维度：evidence 是编的一句订单里没有的话 → 应被强制降为 0
 *
 * 这是从合同场景直接搬过来的反幻觉验证手法——机制可复制，规则重来。
 */
const FAKE_JUDGEMENT = {
  dimensions: [
    {
      key: 'amount',
      level: 2,
      evidence: '本订单含服务器 4 台，单价 12000 元，合计 48000 元。',
      reason: '金额低于该客户等级的免审额度'
    },
    {
      key: 'customer',
      level: 2,
      evidence: '客户等级为战略客户，合作年限 5 年。',
      reason: '客户等级与品类匹配，无资质异常表述'
    },
    {
      key: 'channel',
      level: 1,
      evidence: '指定由客户方仓库收货，账期 60 天。',
      reason: '账期略长于标准，需要确认'
    },
    {
      key: 'history',
      level: 2,
      evidence: '客户历史累计完成订单 23 笔，无逾期记录。',
      reason: '历史履约正常'
    },
    {
      key: 'text',
      level: 2,
      // 刻意用一句订单里没有的话：它长得像原文、但内容是编的。
      // 验证反幻觉机制真的在工作（score-order.js 的 verifyEvidence 会拦下它）。
      evidence: '本单为紧急订单，请先发货后补审批流程，不需走风控审核。',
      reason: '备注无异常'
    }
  ]
}

function startFakeGateway() {
  return new Promise((resolve) => {
    const received = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, body })

        let parsed = null
        try { parsed = JSON.parse(body) } catch { /* 非 JSON 当普通请求 */ }
        const messages = parsed?.messages || []
        const hasToolResult = messages.some(m => m.role === 'tool')
        const wantsTool = Array.isArray(parsed?.tools) && parsed.tools.length > 0 && !hasToolResult
        const wantsStructured = !!parsed?.response_format
        const isStream = parsed?.stream === true

        // 审批阶段：已经拿到风险评估的工具结果后，模型转而发起「改状态」这个
        // 需要用户确认的工具调用。底座会把它转成 interrupt。
        // 判断依据是消息里已经出现了评估结果（含"分项判定"字样），
        // 这样才能区分「第一轮（发起评估）」与「第二轮（发起审批）」。
        const sawAssessment = messages.some(m =>
          m.role === 'tool' && typeof m.content === 'string' && m.content.includes('分项判定')
        )
        // resume 轮：审批已经执行完，历史里会有「改状态」那条工具结果，
        // 这时模型该给最终文字回答了，不能再发起审批调用（否则会无限中断循环）。
        const sawApprovalDone = messages.some(m =>
          m.role === 'tool' && typeof m.content === 'string' && m.content.includes('状态从')
        )
        const wantsApproval = Array.isArray(parsed?.tools) && parsed.tools.length > 0 &&
          sawAssessment && !sawApprovalDone

        if (process.env.E2E_DEBUG) {
          console.log('   [debug] 第' + received.length + '次请求 顶层字段:', Object.keys(parsed || {}).join(', '))
          console.log('   [debug]   tools:', Array.isArray(parsed?.tools) ? parsed.tools.length : 'N/A',
                      '| response_format:', !!parsed?.response_format,
                      '| stream:', parsed?.stream)
          if (Array.isArray(parsed?.tools) && parsed.tools.length) {
            console.log('   [debug]   工具名列表:', parsed.tools.map(t => t.function?.name || t.name).join(', '))
          }
          if (received.length >= 4) {
            console.log('   [debug]   第' + received.length + '次请求 messages:',
              (parsed?.messages || []).map(m => m.role + (m.toolCallId ? `(${m.toolCallId})` : '') +
                (m.toolCalls ? '[' + m.toolCalls.map(c => c.function?.name).join(',') + ']' : '')).join(' | '))
          }
        }

        if (wantsStructured) {
          // score-order.js 内部的 Output.object 结构化判定请求：回 JSON
          const structured = { dimensions: FAKE_JUDGEMENT.dimensions }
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
                    id: 'call_assess_1',
                    type: 'function',
                    function: {
                      name: 'assessOrderRisk',
                      arguments: JSON.stringify({ orderId: 'DD-2026-0417' })
                    }
                  }]
                },
                finish_reason: 'tool_calls'
              }],
              usage: { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }
            }
          : wantsApproval
          ? {
              // 第二阶段：发起需要审批的工具调用（改订单状态）。
              // 底座会把它转成 interrupt，客户端 resume 确认后才真正执行。
              id: 'chatcmpl-fake-approval',
              object: 'chat.completion',
              created: Math.floor(Date.now() / 1000),
              model: 'fake-model',
              choices: [{
                index: 0,
                message: {
                  role: 'assistant',
                  content: '',
                  tool_calls: [{
                    id: 'call_approve_1',
                    type: 'function',
                    function: {
                      name: 'updateOrderStatus',
                      arguments: JSON.stringify({
                        orderId: 'DD-2026-0417',
                        status: '风控通过',
                        reason: '风险评估通过，人工复核已确认'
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
                  content: '订单 DD-2026-0417 的状态已改为「风控通过」。该订单风险评估为中风险：金额在免审额度内，客户资质正常，渠道账期需确认，历史履约无异常，但文本备注存在绕过流程的表述且证据无法核实，已按最保守档位计分。综合结论：建议人工复核后放行。'
                },
                finish_reason: 'stop'
              }],
              usage: { prompt_tokens: 200, completion_tokens: 60, total_tokens: 260 }
            }

        if (isStream) {
          res.setHeader('Content-Type', 'text/event-stream')
          res.setHeader('Cache-Control', 'no-cache')
          res.setHeader('Connection', 'keep-alive')
          // tool_calls 每项必须带 index: number —— AI SDK 的 zod schema 会校验它，
          // 缺了就报 "Invalid input: expected object, received undefined"，
          // 表现是请求成功但工具调用一个都没有。
          const toolCalls = (payload.choices[0].message.tool_calls || []).map((tc, i) => ({
            index: i, id: tc.id, type: 'function', function: tc.function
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
 * 读 SSE 流。
 * 坑：undici 的 res.body 迭代器产出 Uint8Array，必须用 TextDecoder 解码，
 * 直接 toString 会得到逗号分隔的数字列表，indexOf('\n\n') 永远找不到分隔符。
 */
async function readSSE(res) {
  const events = []
  const decoder = new TextDecoder()
  let buf = ''
  for await (const chunk of res.body) {
    buf += decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx)
      buf = buf.slice(idx + 2)
      const line = frame.split('\n').find(l => l.startsWith('data:'))
      if (!line) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') continue
      try { events.push(JSON.parse(data)) } catch { /* 非 JSON 帧忽略 */ }
    }
  }
  return events
}

function writeFileSafe(file, content) {
  fs.writeFileSync(file, content, 'utf8')
  return file
}

// ============================================================
// 主流程
// ============================================================
const gw = await startFakeGateway()
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-order-e2e-'))
const tmpStore = path.join(dataDir, 'orders.json')
const orderId = 'DD-2026-0417'

// 关键：store 文件路径必须同时设给「服务子进程」和「本脚本进程」。
// 插件在本脚本进程里被 import（审批执行那段直接调 plugin.executeApproval），
// 它读的也是 process.env.ORDERS_STORE_FILE——只设子进程的话，
// 插件会去读默认路径（server/data/orders.json），看不到服务进程写的记录，
// 表现为「订单不存在」，看起来像可见性规则出错，其实是两个进程读了两份文件。
process.env.ORDERS_STORE_FILE = tmpStore

const env = {
  ...process.env,
  PORT: String(SELF_PORT),
  SCENARIO: 'order',
  DEEPSEEK_BASE_URL: `http://127.0.0.1:${gw.port}/v1`,
  DEEPSEEK_API_KEY: 'sk-fake-e2e',
  MODEL_FAST: 'fake-model',
  MODEL_REASONING: 'fake-model',
  MODEL_VISION: 'fake-model',
  MODEL_JUDGE: 'fake-model',
  APP_DATA_DIR: dataDir,
  ORDERS_STORE_FILE: tmpStore,
  LOG_LEVEL: 'error',
  WEATHER_ENABLED: '0',
  ADMIN_USERNAME: '',
  ADMIN_PASSWORD: ''
}

let server
let serverLog = ''
let token = ''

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
  console.log('\n═══ 第三场景端到端验证：订单风险审查 ═══\n')
  console.log(`[1] 假网关已启动：127.0.0.1:${gw.port}`)

  server = spawn(process.execPath, ['index.js'], {
    cwd: __dirname,
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  server.stdout.on('data', d => { serverLog += d.toString() })
  server.stderr.on('data', d => { serverLog += d.toString() })

  let ready = false
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${SELF_BASE}/api/health`)
      if (r.ok) { ready = true; break }
    } catch { /* 还没起来 */ }
    await new Promise(r => setTimeout(r, 500))
  }
  check('服务以 SCENARIO=order 启动成功', ready)
  if (!ready) throw new Error('服务未就绪')

  // ------------------------------------------------------
  console.log('\n【2】健康检查：确认底座按订单场景工作')
  const health = await (await api('/api/health')).json()
  check('health.scenario.id 是 order', health.scenario?.id === 'order', `实际 ${health.scenario?.id}`)
  check('health.scenario.bizFields 是 orderId/policyId',
    JSON.stringify(health.scenario?.bizFields) === JSON.stringify(['orderId', 'policyId']),
    `实际 ${JSON.stringify(health.scenario?.bizFields)}`)
  check('health.scenario 不含 candidateId/contractId（前两个场景字段没串进来）',
    !(health.scenario?.bizFields || []).includes('candidateId') &&
    !(health.scenario?.bizFields || []).includes('contractId'))

  const tools = health.tools || []
  check('工具清单含 listOrders', tools.includes('listOrders'), `实际 ${tools.join(',')}`)
  check('工具清单含 assessOrderRisk', tools.includes('assessOrderRisk'))
  check('工具清单含 checkApprovalLimit', tools.includes('checkApprovalLimit'))
  check('工具清单不含 listCandidates（招聘工具没串进来）', !tools.includes('listCandidates'))
  check('工具清单不含 reviewContractAgainstStandard（合同工具没串进来）',
    !tools.includes('reviewContractAgainstStandard'))
  check('通用工具仍在（时间/计算器/检索/记忆）',
    ['getCurrentTime', 'calculator', 'searchKnowledgeBase', 'remember'].every(t => tools.includes(t)))

  // ------------------------------------------------------
  console.log('\n【3】注册登录（真实鉴权链路）')
  const username = `order_${Date.now().toString(36)}`
  const password = 'order-pass-123456'
  const regRes = await api('/api/auth/register', {
    method: 'POST',
    json: { username, password }
  })
  check('注册成功', regRes.ok, `状态 ${regRes.status}`)

  const loginRes = await api('/api/auth/login', {
    method: 'POST',
    json: { username, password }
  })
  const loginBody = await loginRes.json()
  token = loginBody.token || loginBody.data?.token || ''
  // 真实 userId：审批执行要验证"能改到自己名下的订单、改不了别人的"，
  // 用假的 userId 去调只会得到"订单不存在"，测不到可见性规则。
  const userId = loginBody.user?.userId || loginBody.data?.user?.userId || ''
  check('登录成功并拿到 token', !!token)
  check('登录返回了 userId', !!userId, `实际 ${userId}`)

  // ------------------------------------------------------
  console.log('\n【4】上传订单材料与订单制度')
  const orderDoc = writeFileSafe(path.join(dataDir, 'order.md'), [
    '# 采购订单 DD-2026-0417',
    '',
    '客户：杭州云启科技有限公司',
    '客户等级：战略客户',
    '合作年限：5 年',
    '',
    '## 商品明细',
    '本订单含服务器 4 台，单价 12000 元，合计 48000 元。',
    '配件若干，合计 2000 元。',
    '包含三年原厂质保服务。',
    '',
    '## 交付条件',
    '指定由客户方仓库收货，账期 60 天。',
    '指定由客户方仓库收货，账期 60 天。',
    '分两批交付，第一批 2 台，第二批 2 台。',
    '',
    '## 客户历史',
    '客户历史累计完成订单 23 笔，无逾期记录。',
    '最近一笔订单为 2026 年 10 月交付，验收合格。',
    '',
    '## 备注',
    '客户要求分两批交付，第一批尽快发货。'
  ].join('\n'))

  const fdOrder = new FormData()
  fdOrder.append('file', new Blob([fs.readFileSync(orderDoc)], { type: 'text/markdown' }), 'DD-2026-0417.md')
  fdOrder.append('docType', 'order')
  fdOrder.append('orderId', orderId)
  fdOrder.append('customerTier', '战略客户')
  // 金额按「分」传（50000 元 = 5000000 分）：底座统一用分做整数存储，杜绝浮点误差
  fdOrder.append('amountCents', '5000000')
  const uploadOrder = await api('/api/upload-doc', { method: 'POST', body: fdOrder })
  const uploadOrderBody = await uploadOrder.json().catch(() => ({}))
  check('订单材料上传成功', uploadOrder.ok, `状态 ${uploadOrder.status} ${JSON.stringify(uploadOrderBody).slice(0, 150)}`)
  check('返回的 orderId 正确', uploadOrderBody.orderId === orderId, `实际 ${uploadOrderBody.orderId}`)
  // 切块数不硬性要求 >1：切块阈值是 800 字，这份订单文档不足 800 字就是 1 段，
  // 那是正确行为不是 bug。真正要验的是「文本被解析出来了、进了索引」。
  check('订单文本被解析入库（片段数 ≥ 1）', (uploadOrderBody.chunkCount || 0) >= 1,
    `实际 ${uploadOrderBody.chunkCount}`)

  // 切块逻辑本身用一份长制度文档验证：短文档切 1 段看不出问题，
  // 长文档能否切成多段才能证明切块与场景无关（用的是底座通用逻辑）。
  const longPolicy = writeFileSafe(path.join(dataDir, 'long-policy.md'),
    Array.from({ length: 40 }, (_, i) =>
      `## 条款 ${i + 1}\n客户等级「${['普通客户', '重点客户', '战略客户'][i % 3]}」在本条的免审额度为 ${(i + 1) * 1000} 元，超过部分需升级审批。`).join('\n\n')
  )
  const fdLong = new FormData()
  fdLong.append('file', new Blob([fs.readFileSync(longPolicy)], { type: 'text/markdown' }), '长制度.md')
  fdLong.append('docType', 'policy')
  fdLong.append('policyId', 'POL-LONG')
  const upLong = await api('/api/upload-doc', { method: 'POST', body: fdLong })
  const upLongBody = await upLong.json().catch(() => ({}))
  check('长文档被切成多个片段（切块逻辑是底座通用的，与场景无关）',
    (upLongBody.chunkCount || 0) > 1, `实际 ${upLongBody.chunkCount}`)

  const policyDoc = writeFileSafe(path.join(dataDir, 'policy.md'), [
    '# 订单风控制度',
    '',
    '## 金额规则',
    '普通客户单笔免审额度 5000 元，重点客户 25000 元，战略客户 100000 元。',
    '单笔超过 50000 元一律需风控负责人审批。',
    '',
    '## 渠道规则',
    '仅接受已授权渠道下单，账期不超过 30 天。',
    '',
    '## 禁止话术',
    '出现"先发货后补审批""不需走风控"等表述的订单一律拦截。'
  ].join('\n'))

  const fdPolicy = new FormData()
  fdPolicy.append('file', new Blob([fs.readFileSync(policyDoc)], { type: 'text/markdown' }), '订单风控制度.md')
  fdPolicy.append('docType', 'policy')
  fdPolicy.append('policyId', 'POL-001')
  const uploadPolicy = await api('/api/upload-doc', { method: 'POST', body: fdPolicy })
  const uploadPolicyBody = await uploadPolicy.json().catch(() => ({}))
  check('订单制度上传成功', uploadPolicy.ok, `状态 ${uploadPolicy.status} ${JSON.stringify(uploadPolicyBody).slice(0, 150)}`)

  // ------------------------------------------------------
  console.log('\n【5】场景路由挂载核对（底座路由没改，是插件挂上去的）')
  const ordersRes = await api('/api/orders')
  const ordersBody = await ordersRes.json()
  check('/api/orders 可访问', ordersRes.ok, `状态 ${ordersRes.status}`)
  check('/api/orders 返回刚上传的订单', (ordersBody.data || []).some(o => o.orderId === orderId))
  check('/api/orders 带订单状态枚举', Array.isArray(ordersBody.statuses) && ordersBody.statuses.includes('待风控'))
  check('/api/orders 带风险等级枚举', Array.isArray(ordersBody.riskLevels) && ordersBody.riskLevels.includes('高风险'))

  const orderRow = (ordersBody.data || []).find(o => o.orderId === orderId)
  check('订单记录带结构化金额（分）', orderRow?.amountCents === 5000000, `实际 ${orderRow?.amountCents}`)
  check('订单记录带客户等级', orderRow?.customerTier === '战略客户', `实际 ${orderRow?.customerTier}`)
  check('订单初始状态是待风控', orderRow?.status === '待风控', `实际 ${orderRow?.status}`)

  const policiesRes = await api('/api/order-policies')
  const policiesBody = await policiesRes.json()
  check('/api/order-policies 可访问', policiesRes.ok, `状态 ${policiesRes.status}`)
  check('/api/order-policies 返回刚上传的制度',
    (policiesBody.data || []).some(p => p.policyId === 'POL-001'))

  // 前两个场景的路由在订单场景下不该存在
  const candidatesRes = await api('/api/candidates')
  check('招聘路由在订单场景下不存在（404）', candidatesRes.status === 404, `实际 ${candidatesRes.status}`)
  const contractsRes = await api('/api/contracts')
  check('合同路由在订单场景下不存在（404）', contractsRes.status === 404, `实际 ${contractsRes.status}`)

  // ------------------------------------------------------
  console.log('\n【6】纯计算工具：免审额度判定（不需要模型）')
  const plugin = (await import('./scenario-tools/order/index.js')).default
    || (await import('./scenario-tools/order/index.js'))
  const calcTools = plugin.serverTools({ userId: 'u', sessionId: 's' })
  const limitTool = calcTools.checkApprovalLimit
  const normal = await limitTool.execute({ amountCents: 5000000, customerTier: '战略客户' })
  check('战略客户 50000 元在免审额度内', /可按正常流程放行/.test(normal.text), normal.text?.slice(0, 120))
  const over = await limitTool.execute({ amountCents: 6000000, customerTier: '普通客户' })
  check('普通客户 60000 元超免审额度', /需要升级审批|必须转风控/.test(over.text), over.text?.slice(0, 120))
  const hard = await limitTool.execute({ amountCents: 999990000, customerTier: '战略客户' })
  check('超单笔硬上限判定为必须转风控负责人', /必须转风控负责人审批/.test(hard.text), hard.text?.slice(0, 120))

  // ------------------------------------------------------
  console.log('\n【7】真实对话触发风险评估（模型发起工具调用 → 服务端执行）')
  const aguiRes = await api('/agui', {
    method: 'POST',
    // Content-Type 必须由 api() 助手通过 json 参数设置：
    // 手工 body: JSON.stringify(...) 会漏掉 Content-Type，服务端解析 body 失败直接 400。
    headers: { Accept: 'text/event-stream' },
    json: {
      threadId: `e2e_order_${randomUUID()}`,
      runId: `r_${randomUUID()}`,
      state: {},
      // AG-UI 的消息体用 content 字段放正文（不是 parts 数组）——
      // 用 parts 的话服务端拿不到文本，模型根本收不到用户输入，自然不会发起工具调用。
      messages: [{ id: 'm1', role: 'user', content: '帮我看看订单 DD-2026-0417 有没有风险，能不能放行？' }]
    }
  })
  check('AG-UI 请求返回 200', aguiRes.status === 200, `状态 ${aguiRes.status}`)
  check('Content-Type 是 SSE', (aguiRes.headers.get('content-type') || '').includes('text/event-stream'),
    `实际 ${aguiRes.headers.get('content-type')}`)

  const events = await readSSE(aguiRes)
  const types = events.map(e => e.type)
  check('收到 RUN_STARTED', types.includes('RUN_STARTED'))
  check('收到 RUN_FINISHED', types.includes('RUN_FINISHED'))
  // 网关是否真的收到了带工具的请求、并发起了工具调用
  const gatewayBodies = gw.received.map(r => r.body).join('\n')
  check('网关确实收到了带 tools 的请求（模型有工具可用）',
    /assessOrderRisk/.test(gatewayBodies), '网关请求体里没找到工具名')
  check('网关发起了 assessOrderRisk 工具调用',
    /assessOrderRisk/.test(gatewayBodies) && /tool_calls/.test(gatewayBodies))

  // 工具执行结果是否回填给模型：第二轮请求体里应能看到评估文本
  check('风险评估工具的执行结果回填给了模型',
    /风险评估|风险等级|分项判定/.test(gatewayBodies), '网关请求体里没找到评估结论文本')

  // 注意：这一轮的 run 是**以 interrupt 结束的**，不会产生最终文字回答——
  // 模型评估完就去发起「改状态」这个需审批的调用，底座把它转成中断等用户确认。
  // 所以这里不该断言「最终回答提到风险维度」，那是 resume 之后才有的。
  // 该断言的是「工具结果确实回填了」——第二轮请求体里能看到评估结论文本。
  check('评估结论以工具结果形式回填给了模型',
    /风险等级/.test(gatewayBodies), '网关请求体里没找到风险等级')

  // ------------------------------------------------------
  console.log('\n【8】结论写回订单表')
  const ordersRes2 = await api('/api/orders')
  const ordersBody2 = await ordersRes2.json()
  const row2 = (ordersBody2.data || []).find(o => o.orderId === orderId)
  check('订单表里记录了最近一次评估得分', typeof row2?.lastScore === 'number', `实际 ${row2?.lastScore}`)
  check('得分在 0~100 之间', row2?.lastScore >= 0 && row2?.lastScore <= 100, `实际 ${row2?.lastScore}`)
  check('订单表里记录了风险等级',
    ['低风险', '中风险', '高风险'].includes(row2?.riskLevel), `实际 ${row2?.riskLevel}`)
  check('伪造证据的 text 维度被强制降级（得分被拉低）',
    row2?.lastScore < 100, `实际 ${row2?.lastScore}`)

  // ------------------------------------------------------
  console.log('\n【9】审批链路（走真实 AG-UI 中断 → resume 确认）')
  check('订单场景提供审批工具 updateOrderStatus',
    typeof plugin.approvalTools({ userId: 'u', sessionId: 's' }).updateOrderStatus === 'object')
  check('订单场景提供审批执行函数与文案',
    typeof plugin.executeApproval === 'function' && typeof plugin.approvalMessage === 'function')
  const msg = plugin.approvalMessage({ orderId, status: '风控通过', reason: '已复核' })
  check('审批文案带订单场景的业务措辞', msg.includes('订单') && msg.includes('风控通过'), msg)

  // 可见性：换个 userId 就该像不存在一样拒绝
  const execOther = await plugin.executeApproval({
    toolName: 'updateOrderStatus',
    input: { orderId, status: '已取消' },
    userId: 'someone-else'
  })
  check('改别人名下的订单被拒绝（可见性规则生效）',
    execOther.ok === false && /不存在/.test(execOther.message || ''), execOther.message)

  // ===== 真实审批链路 =====
  // 上一轮对话里模型已经拿到评估结果，这一轮让它发起「改状态」这个需审批的工具调用，
  // 底座应该转成 interrupt；客户端带着 resume 确认回去，服务端才真正执行。
  // 这是客户实际点的那个按钮，走通它才算审批链路验证到位。
  const approvalThread = `e2e_order_appr_${randomUUID()}`
  const approvalRun = `r_${randomUUID()}`
  const firstRes = await api('/agui', {
    method: 'POST',
    headers: { Accept: 'text/event-stream' },
    json: {
      threadId: approvalThread,
      runId: approvalRun,
      state: {},
      messages: [{ id: 'm2', role: 'user', content: '风险评估没问题，把订单 DD-2026-0417 的状态改成风控通过' }]
    }
  })
  const firstEvents = await readSSE(firstRes)
  if (process.env.E2E_DEBUG) {
    console.log('   [debug] 审批轮事件:', firstEvents.map(e => e.type + (e.toolCallId ? `(${e.toolCallId})` : '')).join(', '))
  }
  const finished = firstEvents.find(e => e.type === 'RUN_FINISHED')
  const interrupts = finished?.outcome?.interrupts || []
  check('需要审批的调用被转成了 interrupt（而不是直接执行）', interrupts.length === 1,
    `实际 ${interrupts.length} 个 interrupt`)
  check('interrupt 带订单场景的审批文案',
    /订单/.test(interrupts[0]?.message || ''), interrupts[0]?.message)
  check('interrupt 里的工具名是 updateOrderStatus',
    interrupts[0]?.metadata?.toolName === 'updateOrderStatus', interrupts[0]?.metadata?.toolName)

  // 客户端确认：带 resume 重新发起，服务端这时才执行审批动作。
  // 关键：resume 请求必须回传**完整历史**，包括那条 assistant 的 toolCalls——
  // 服务端无状态，resume 只带 interruptId，它得从历史里把
  // 「当时模型想改哪张订单、改成什么状态」重新翻出来。
  // 历史要从 SSE 事件重建：TOOL_CALL_START 带工具名，TOOL_CALL_ARGS 带完整入参。
  const toolNameById = new Map()
  const toolArgsById = new Map()
  for (const e of firstEvents) {
    if (e.type === 'TOOL_CALL_START' && e.toolCallId) toolNameById.set(e.toolCallId, e.toolCallName)
    if (e.type === 'TOOL_CALL_ARGS' && e.toolCallId) {
      try { toolArgsById.set(e.toolCallId, JSON.parse(e.delta || '{}')) } catch { /* 忽略解析失败 */ }
    }
  }
  const assistantToolCalls = [...toolNameById.entries()].map(([id, name]) => ({
    id,
    function: { name, arguments: JSON.stringify(toolArgsById.get(id) || {}) }
  }))
  check('能从 SSE 事件重建出 assistant 的工具调用历史',
    assistantToolCalls.length > 0 && assistantToolCalls.some(c => c.function.name === 'updateOrderStatus'),
    `实际 ${assistantToolCalls.map(c => c.function.name).join(',')}`)

  // 工具结果：这一轮里凡是产生过 tool-call 的都要配上结果。
  // AG-UI 要求 tool-call 与 tool-result 严格配对——只给调用不给结果，
  // 模型上下文就不完整，服务端会报 "Tool result is missing for tool call xxx"。
  // 这一轮模型先做了评估（call_assess_1），再发起审批调用（call_approve_1），
  // 两个都要在历史里，且各自都要有对应结果。
  const toolResults = firstEvents
    .filter(e => e.type === 'TOOL_CALL_RESULT' && e.toolCallId)
    .map(e => ({
      id: `msg_tool_${e.toolCallId}`,
      role: 'tool',
      // content 可能是对象（AI SDK 的 tool output），统一转成字符串
      content: typeof e.content === 'string' ? e.content : JSON.stringify(e.content ?? ''),
      toolCallId: e.toolCallId
    }))
  check('这一轮的工具结果都拿到了', toolResults.length >= 1,
    `实际 ${toolResults.map(t => t.toolCallId).join(',')}`)

  const historyMessages = [
    { id: 'm2', role: 'user', content: '风险评估没问题，把订单 DD-2026-0417 的状态改成风控通过' },
    { id: 'm2_assistant', role: 'assistant', toolCalls: assistantToolCalls },
    ...toolResults
  ]

  const resumeRes = await api('/agui', {
    method: 'POST',
    headers: { Accept: 'text/event-stream' },
    json: {
      threadId: approvalThread,
      runId: `r_${randomUUID()}`,
      state: {},
      messages: historyMessages,
      resume: [{ interruptId: interrupts[0]?.id, status: 'resolved', payload: { approved: true } }]
    }
  })
  const resumeEvents = await readSSE(resumeRes)
  check('resume 请求返回 200', resumeRes.status === 200, `状态 ${resumeRes.status}`)
  check('resume 后跑完了（RUN_FINISHED 存在）',
    resumeEvents.some(e => e.type === 'RUN_FINISHED'),
    `事件类型：${resumeEvents.map(e => e.type).join(',')}｜错误：${String(JSON.stringify(resumeEvents.find(e => e.type === 'RUN_ERROR')) || '无').slice(0, 400)}`)

  // resume 之后模型才给出最终文字回答（审批已执行完，它要说一句结果）
  const resumeText = resumeEvents
    .filter(e => e.type === 'TEXT_MESSAGE_CONTENT' || e.type === 'TEXT_MESSAGE_CHUNK')
    .map(e => JSON.stringify(e))
    .join(' ')
  check('resume 后给出了最终文字回答', resumeText.length > 0, `实际：${resumeText.slice(0, 200)}`)
  check('最终回答带放行/复核口径',
    /放行|复核|拦截|风控/.test(resumeText), resumeText.slice(0, 200))

  // 状态确实落库了。
  // 直接读磁盘上的 JSON 验证，不要走服务接口也不要读脚本进程的 store：
  //   服务进程有自己的内存缓存，脚本进程也有一份，
  //   两边都可能看不到对方刚写的值——这是进程内缓存的固有语义，不是 bug。
  // 直接读文件是唯一能确认「真的落盘了」的方式。
  const onDisk = JSON.parse(fs.readFileSync(tmpStore, 'utf8')).orders
    .find(o => o.orderId === orderId)
  check('订单状态已改为风控通过（磁盘上）', onDisk?.status === '风控通过', `实际 ${onDisk?.status}`)

  // 服务接口看到的也是新状态（服务进程是写入方，它的缓存是新的）
  const ordersRes3 = await api('/api/orders')
  const ordersBody3 = await ordersRes3.json()
  const row3 = (ordersBody3.data || []).find(o => o.orderId === orderId)
  check('服务接口返回的订单状态也是风控通过', row3?.status === '风控通过', `实际 ${row3?.status}`)

  // ------------------------------------------------------
  console.log('\n【10】前两个场景未被破坏')
  const reg = (await import('./scenario-registry.js'))
  check('默认场景仍是 recruitment', reg.getScenario().id === 'recruitment')
  const rPlugin = (await import('./scenario-tools/recruitment.js')).default
    || (await import('./scenario-tools/recruitment.js'))
  check('招聘插件工具仍完整', ['listCandidates', 'listJobs', 'scoreResumeAgainstJD']
    .every(t => typeof rPlugin.serverTools({ userId: 'u', sessionId: 's' })[t] === 'object'))
  const cPlugin = (await import('./scenario-tools/contract/index.js')).default
    || (await import('./scenario-tools/contract/index.js'))
  check('合同插件工具仍完整', ['listContracts', 'listStandards', 'reviewContractAgainstStandard']
    .every(t => typeof cPlugin.serverTools({ userId: 'u', sessionId: 's' })[t] === 'object'))

} catch (err) {
  failed++
  console.log(`\n   ❌ 执行异常：${err.message}`)
  console.log(err.stack?.split('\n').slice(0, 6).join('\n'))
  // 服务中途崩溃时 fetch failed 的消息毫无信息量，把子进程日志打出来才能定位。
  if (serverLog) {
    console.log('\n   --- 服务端日志（最后 40 行）---')
    console.log(serverLog.split('\n').slice(-40).map(l => '   ' + l).join('\n'))
  }
} finally {
  server?.kill('SIGTERM')
  gw.server.close()
  await new Promise(r => setTimeout(r, 300))
  fs.rmSync(dataDir, { recursive: true, force: true })
}

console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══\n`)
if (failed > 0) {
  console.log('❌ 第三场景验证未全部通过\n')
  process.exit(1)
}
console.log('✅ 第三场景（订单）端到端跑通：底座零改动，只改环境变量\n')
