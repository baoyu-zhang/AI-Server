/**
 * fake-internal-gateway.mjs —— 演练用「假内网大模型网关」
 *
 * 用途：在客户机交付演练里扮演客户的 OpenAI 兼容内网网关（vLLM / one-api / Ollama），
 * 让「网关接通后的 AI 对话」可以在没有真实网关时先端到端验证一遍。
 *
 * 这不是产品代码，只是演练工具。它做三件事：
 *   1) 监听 0.0.0.0:<PORT>（默认 9999），容器可经宿主 IP 访问；
 *   2) 同时支持流式 SSE 与非流式 JSON —— 真实对话走 streamText 要 SSE，
 *      记忆写入判断走非流式，两种都要能解析；
 *   3) 把每次 /v1/chat/completions 的「模型名 + 是否流式」写到日志文件，
 *      用来核对 MODEL_JUDGE 有没有漏配（漏配会打 deepseek-chat）。
 *
 * 跑法（在客户机 VM 里）：
 *   node fake-internal-gateway.mjs > /tmp/fake-gw.log 2>&1 &
 *   echo $! > /tmp/fake-gw.pid
 * 停：
 *   kill "$(cat /tmp/fake-gw.pid)"
 */
import http from 'node:http'
import fs from 'node:fs'

const PORT = Number(process.env.FAKE_GW_PORT || 9999)
const LOG = process.env.FAKE_GW_LOG || '/tmp/fake-gw.log'
const REPLY = process.env.FAKE_GW_REPLY || '内网网关已响应'

function log(line) {
  const msg = `[${new Date().toISOString()}] ${line}\n`
  fs.appendFileSync(LOG, msg)
  process.stdout.write(msg)
}

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => { body += c })
  req.on('end', () => {
    // /v1/models 探测：一键安装验收会打这个端点
    if (req.url?.startsWith('/v1/models')) {
      res.setHeader('Content-Type', 'application/json')
      const models = ['qwen2.5-14b-instruct', 'deepseek-r1-distill-qwen-14b', 'qwen2.5-vl-7b-instruct'].map(id => ({ id, object: 'model' }))
      res.end(JSON.stringify({ object: 'list', data: models }))
      log(`GET ${req.url} -> ${models.length} models`)
      return
    }

    if (!req.url?.includes('/chat/completions')) {
      res.statusCode = 404
      res.end('not found')
      return
    }

    let model = '(unknown)'
    let stream = false
    try {
      const parsed = JSON.parse(body)
      model = parsed.model || '(unknown)'
      stream = parsed.stream === true
    } catch { /* 解析失败也照常回，日志里标 unknown */ }
    log(`POST /v1/chat/completions model=${model} stream=${stream}`)

    const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model }

    if (!stream) {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({
        id: 'chatcmpl-fake',
        object: 'chat.completion',
        created: base.created,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: REPLY }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 }
      }))
      return
    }

    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    const write = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`)
    write({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
    // 按字符切块，模拟真实流式逐字输出
    for (const ch of REPLY) {
      write({ ...base, choices: [{ index: 0, delta: { content: ch }, finish_reason: null }] })
    }
    write({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } })
    res.write('data: [DONE]\n\n')
    res.end()
  })
})

server.listen(PORT, '0.0.0.0', () => {
  log(`假内网网关已启动，监听 0.0.0.0:${PORT}，回复语：${REPLY}`)
})
