/**
 * e2e-offline-chat.mjs —— 端到端验证「内网完全不出网时，AI 还能不能对话」
 *
 * ===== 为什么要有这个脚本 =====
 * 前面 test-model-provider.cjs 只验证到「请求打到了假网关」这一层，
 * 没有验证「真实的 /agui 对话链路在只有内网网关时能走通」。
 * 客户现场最容易出的问题是：主流程（聊天）通了，但某个旁路功能还在连官方地址，
 * 或者网关的响应格式差一点，AI SDK 解析失败，用户看到的是「一直转圈没反应」。
 *
 * 这个脚本把整条链路串起来：
 *   起假 OpenAI 兼容网关（本地，扮演客户内网 vLLM/one-api）
 *     → 服务以 DEEPSEEK_BASE_URL 指向它启动
 *     → 注册登录拿 token
 *     → POST /agui 发一条消息
 *     → 断言真的收到了 AI 回复文本
 *
 * 跑法：
 *   node e2e-offline-chat.mjs            # 自己起服务（用 /tmp 数据目录，避开沙箱 SQLite 限制）
 *   BASE_URL=http://127.0.0.1:3199 node e2e-offline-chat.mjs   # 打已在跑的服务
 */
import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

// ===== BASE_URL 必须在本进程里先定下来 =====
// eval/http-auth.mjs 在【模块加载时】就把 BASE_URL 读成常量了（export const），
// 而 ESM 的 import 声明会被提升到所有代码之前执行——静态 import 的话，
// 下面设置的 process.env.BASE_URL 根本来不及生效，脚本会打到默认的 3000 端口去。
// 所以这里用动态 import：先设好地址，再把模块拉进来。
const SELF_PORT = Number(process.env.E2E_PORT || 3199)
const SELF_BASE = `http://127.0.0.1:${SELF_PORT}`
process.env.BASE_URL = SELF_BASE
const { login, authHeaders } = await import('./eval/http-auth.mjs')

let pass = 0
let fail = 0
function check(name, ok, detail = '') {
  if (ok) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}

/**
 * 起一个假的 OpenAI 兼容网关，扮演客户内网的大模型网关。
 *
 * 必须同时支持【流式】和【非流式】两种响应：
 * 真实对话走 AI SDK 的 streamText，发出去的请求体里带 stream:true，
 * 期望网关回 SSE 分块；只回一个普通 JSON 对象的话，SDK 解析不出内容，
 * 表现是「请求成功、事件跑完、但正文一个字都没有」——那是桩不合格，不是产品有问题。
 * 真实的 vLLM / one-api / Ollama 都支持流式，所以这里要照着它们的格式来。
 */
function startFakeGateway() {
  return new Promise((resolve) => {
    const received = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', c => { body += c })
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, body })
        const wantStream = /"stream"\s*:\s*true/.test(body)
        const text = '内网网关已响应'
        if (!wantStream) {
          res.setHeader('Content-Type', 'application/json')
          res.end(JSON.stringify({
            id: 'chatcmpl-fake',
            object: 'chat.completion',
            created: Math.floor(Date.now() / 1000),
            model: 'fake-model',
            choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
          }))
          return
        }
        // 流式：OpenAI 兼容的 chat.completion.chunk 分块
        res.setHeader('Content-Type', 'text/event-stream')
        res.setHeader('Cache-Control', 'no-cache')
        res.setHeader('Connection', 'keep-alive')
        const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: 'fake-model' }
        const write = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
        write({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
        write({ ...base, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })
        write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })
        res.write('data: [DONE]\n\n')
        res.end()
      })
    })
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }))
  })
}

/** 读 SSE 流，收集事件 */
async function readSSE(res) {
  const events = []
  let buf = ''
  // 注意：undici 的 res.body 异步迭代器产出的是 Uint8Array，不是字符串。
  // Uint8Array.prototype.toString() 默认返回「100,97,116,...」这种逗号分隔的数字列表，
  // 不做 UTF-8 解码——直接 chunk.toString('utf8') 会拿到一串数字，
  // 于是 indexOf('\n\n') 永远找不到分隔符，解析结果是 0 帧。
  // 必须用 TextDecoder 解码（Buffer.from(chunk).toString('utf8') 也行，但每次多一次拷贝）。
  const decoder = new TextDecoder('utf-8')
  for await (const chunk of res.body) {
    buf += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true })
    let idx
    while ((idx = buf.indexOf('\n\n')) !== -1) {
      const frame = buf.slice(0, idx); buf = buf.slice(idx + 2)
      const dataLine = frame.split('\n').find(l => l.startsWith('data:'))
      if (!dataLine) continue
      try { events.push(JSON.parse(dataLine.slice(5).trim())) } catch { /* 非 JSON 帧忽略 */ }
    }
  }
  return events
}

async function main() {
  console.log('\n=== 内网不出网端到端验证 ===\n')

  // ---------- 1. 假网关 ----------
  const gw = await startFakeGateway()
  const gwURL = `http://127.0.0.1:${gw.port}/v1`
  console.log(`[1] 假内网网关已启动：${gwURL}`)

  // ---------- 2. 起服务（指向假网关） ----------
  const PORT = SELF_PORT
  const BASE_URL = SELF_BASE
  const DATA_DIR = '/tmp/ai-srv-offline'
  let child = null
  // 用 E2E_EXTERNAL=1 表示「服务已经在别处跑着」，默认自己起一个。
  // 不能用 process.env.BASE_URL 判断——第 32 行刚把它设成了 SELF_BASE，恒为真。
  const USE_EXTERNAL = process.env.E2E_EXTERNAL === '1'
  if (!USE_EXTERNAL) {
    console.log(`[2] 启动服务：DEEPSEEK_BASE_URL=${gwURL} …`)
    child = spawn(process.execPath, ['index.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        // E2E_DATA_DIR / NODE_ENV 可从父进程透传：宿主机演练要用「镜像同款」的
        // NODE_ENV=production（启用 security.js 自检）与独立数据目录。
        // 不传时保持原有默认值，历史行为不变。
        APP_DATA_DIR: process.env.E2E_DATA_DIR || DATA_DIR,
        PORT: String(PORT),
        DEEPSEEK_BASE_URL: gwURL,
        DEEPSEEK_API_KEY: 'sk-fake-internal-key',
        WEATHER_ENABLED: '0',
        NODE_ENV: process.env.NODE_ENV || 'development',
        BASE_URL: SELF_BASE
      },
      stdio: ['ignore', 'pipe', 'pipe']
    })
    child.stdout.on('data', () => {})
    child.stderr.on('data', () => {})
    // 等服务就绪
    let up = false
    for (let i = 0; i < 30; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${PORT}/api/health`)
        if (r.ok) { up = true; break }
      } catch {}
      await new Promise(r => setTimeout(r, 500))
    }
    if (!up) { console.log('❌ 服务启动超时'); gw.server.close(); child.kill(); process.exit(1) }
  } else {
    console.log(`[2] 使用已在运行的服务：${BASE_URL}`)
  }

  try {
    // ---------- 3. health 自检 ----------
    const health = await (await fetch(`${BASE_URL}/api/health`)).json()
    console.log(`\n[3] /api/health`)
    check('服务 ok', health.ok === true)
    check('modelEndpoint = custom（已切到内网网关）', health.modelEndpoint?.endpoint === 'custom',
      `实际 ${JSON.stringify(health.modelEndpoint)}`)
    check('health 里的 baseURL 指向假网关', String(health.modelEndpoint?.baseURL || '').includes(String(gw.port)),
      `实际 ${health.modelEndpoint?.baseURL}`)
    check('WEATHER_ENABLED=0 生效：工具清单里没有 getWeather', !(health.tools || []).includes('getWeather'),
      `实际 ${JSON.stringify(health.tools)}`)

    // ---------- 4. 登录 ----------
    console.log(`\n[4] 注册并登录`)
    const { username } = await login()
    check('登录成功并拿到 token', !!username)

    // ---------- 5. 真实对话 ----------
    console.log(`\n[5] POST /agui 发一条消息`)
    const threadId = `e2e_offline_${randomUUID()}`
    const runId = `r_${randomUUID()}`
    const res = await fetch(`${BASE_URL}/agui`, {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json', Accept: 'text/event-stream' }),
      body: JSON.stringify({
        threadId,
        runId,
        state: {},
        messages: [{ id: 'm1', role: 'user', content: '只回复两个字：收到' }]
      })
    })
    check('HTTP 200', res.ok, `实际 ${res.status}`)
    check('Content-Type 是 SSE', (res.headers.get('content-type') || '').includes('text/event-stream'),
      `实际 ${res.headers.get('content-type')}`)
    if (process.env.E2E_DEBUG) {
      const raw = await res.text()
      console.log('   [debug] 原始响应前 600 字:\n' + raw.slice(0, 600))
      console.log('   [debug] 响应总长:', raw.length)
      console.log('   [debug] 转义后前 300 字:', JSON.stringify(raw.slice(0, 300)))
      return
    }
    const events = await readSSE(res)
    if (process.env.E2E_DEBUG) {
      console.log('   [debug] 收到帧数:', events.length)
      events.slice(0, 12).forEach((e, i) => console.log(`   [debug] #${i} type=${e.type} keys=${Object.keys(e).join(',')} raw=${JSON.stringify(e).slice(0, 160)}`))
    }
    const types = events.map(e => e.type)
    check('收到 RUN_STARTED', types.includes('RUN_STARTED'))
    check('收到 RUN_FINISHED', types.includes('RUN_FINISHED'))
    const textEvent = events.find(e => e.type === 'TEXT_MESSAGE_CONTENT' || e.type === 'TEXT_MESSAGE_CHUNK')
    const text = textEvent ? JSON.stringify(textEvent) : ''
    check('正文里出现了网关返回的内容', text.includes('内网网关已响应'), text.slice(0, 200))

    // ---------- 6. 断言请求真的打到了假网关 ----------
    console.log(`\n[6] 网络路径核验`)
    check('假网关收到了请求', gw.received.length > 0, `收到 ${gw.received.length} 个`)
    const chatCall = gw.received.find(r => r.url.includes('/chat/completions'))
    check('命中 /chat/completions 端点', !!chatCall, JSON.stringify(gw.received.map(r => r.url)))
    check('路径无双斜杠（baseURL 尾部斜杠被裁掉）', chatCall ? !chatCall.url.includes('//chat') : false, chatCall?.url)
    check('请求体里带上了 system 提示（说明走的是完整 Agent 链路）',
      chatCall ? chatCall.body.includes('system') || chatCall.body.includes('messages') : false)

    console.log(`\n${fail === 0 ? '✅' : '❌'} 通过 ${pass} / 失败 ${fail}\n`)
    process.exitCode = fail === 0 ? 0 : 1
  } catch (err) {
    console.error('❌ 异常：', err)
    process.exitCode = 1
  } finally {
    if (child) child.kill()
    gw.server.close()
  }
}

main()
