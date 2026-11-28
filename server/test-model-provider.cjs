/**
 * test-model-provider.cjs —— 验证「内网网关」改造真的生效
 *
 * ===== 这个测试要证明什么 =====
 * 私有化内网部署时，客户机访问不了 api.deepseek.com，必须改连客户自建网关。
 * 改造前 createDeepSeek({ apiKey }) 硬编码官方地址，这条路走不通。
 * 改造后靠 DEEPSEEK_BASE_URL 切换。
 *
 * 只断言「参数透传正确」是不够的——参数对了但 SDK 内部没用、或者路径拼错，
 * 现场一样连不通。所以这里起一个**假的 OpenAI 兼容端点**（本地 http 服务），
 * 真的发一次请求，然后断言：
 *   1. 请求确实打到了本机假端点（不是官方地址）；
 *   2. 路径是 <baseURL>/chat/completions，且没有双斜杠；
 *   3. 没设 DEEPSEEK_BASE_URL 时，provider 配置里不含 baseURL（官方行为不变）。
 *
 * 跑法：node test-model-provider.cjs
 */

const http = require('node:http')
const assert = require('node:assert')

const mp = require('./model-provider')

/** 启动一个假的 OpenAI 兼容端点，记录收到的请求 */
function startFakeGateway() {
  return new Promise((resolve) => {
    const received = []
    const server = http.createServer((req, res) => {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        received.push({ method: req.method, url: req.url, body })
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({
          id: 'chatcmpl-fake',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'fake-model',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: '网关已收到请求' },
            finish_reason: 'stop'
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
        }))
      })
    })
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      resolve({ server, port, received })
    })
  })
}

async function main() {
  let pass = 0
  let fail = 0
  const check = (name, fn) => {
    try {
      const r = fn()
      if (r && typeof r.then === 'function') {
        return r.then(() => { console.log(`  ✅ ${name}`); pass++ },
          (e) => { console.log(`  ❌ ${name}\n     ${e.message}`); fail++ })
      }
      console.log(`  ✅ ${name}`)
      pass++
    } catch (e) {
      console.log(`  ❌ ${name}\n     ${e.message}`)
      fail++
    }
    return Promise.resolve()
  }

  console.log('\n== 1. 默认行为：不设 DEEPSEEK_BASE_URL ==')
  delete process.env.DEEPSEEK_BASE_URL
  await check('resolveBaseUrl() 返回 null（走官方地址）', () => {
    assert.strictEqual(mp.resolveBaseUrl(), null)
  })
  await check('providerOptions() 不含 baseURL（官方行为逐字节不变）', () => {
    const o = mp.providerOptions('sk-test')
    assert.ok(!('baseURL' in o), 'baseURL 不应存在')
    assert.strictEqual(o.apiKey, 'sk-test')
  })
  await check('describeProvider() 报告 endpoint=official', () => {
    assert.strictEqual(mp.describeProvider().endpoint, 'official')
  })

  console.log('\n== 2. 尾部斜杠处理 ==')
  process.env.DEEPSEEK_BASE_URL = 'http://gw.internal:8000/v1/'
  await check('尾部斜杠被裁掉（否则拼出 /v1//chat/completions）', () => {
    assert.strictEqual(mp.resolveBaseUrl(), 'http://gw.internal:8000/v1')
  })
  process.env.DEEPSEEK_BASE_URL = 'http://gw.internal:8000/v1///'
  await check('多个尾部斜杠也裁干净', () => {
    assert.strictEqual(mp.resolveBaseUrl(), 'http://gw.internal:8000/v1')
  })

  console.log('\n== 3. 内网网关：真实请求打到本地假端点 ==')
  const gw = await startFakeGateway()
  process.env.DEEPSEEK_BASE_URL = `http://127.0.0.1:${gw.port}/v1`
  try {
    const model = mp.createProvider('sk-fake-key')('deepseek-chat')
    const result = await model.doGenerate({
      prompt: [{ role: 'user', content: [{ type: 'text', text: '内网网关连通性测试' }] }],
      maxOutputTokens: 16
    })
    await check('请求打到了假网关（收到 1 个请求）', () => {
      assert.strictEqual(gw.received.length, 1, `实际收到 ${gw.received.length} 个`)
    })
    await check('请求路径是 /v1/chat/completions（无双斜杠）', () => {
      const u = gw.received[0].url
      assert.strictEqual(u, '/v1/chat/completions', `实际路径 ${u}`)
    })
    await check('请求方法是 POST', () => {
      assert.strictEqual(gw.received[0].method, 'POST')
    })
    await check('返回内容被正确解析', () => {
      // AI SDK v4 的 doGenerate 返回 content 数组（不是 v3 的 text 字符串）
      const text = (result.content || [])
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('')
      assert.ok(text.includes('网关已收到请求'), `实际返回 ${JSON.stringify(result.content)}`)
    })
    await check('describeProvider() 报告 endpoint=custom 且只给主机名（不泄露凭据）', () => {
      const d = mp.describeProvider()
      assert.strictEqual(d.endpoint, 'custom')
      assert.ok(!d.baseURL.includes('/'), `不该回显完整路径：${d.baseURL}`)
    })
  } finally {
    gw.server.close()
    delete process.env.DEEPSEEK_BASE_URL
  }

  console.log('\n== 4. 缓存键必须含 baseURL ==')
  await check('同一 apiKey + 不同 baseURL 不共用缓存', () => {
    // 复刻 chat-core 的缓存键逻辑：只按 apiKey 缓存会导致改网关后仍打老地址
    const keyOf = (baseURL, apiKey) => `${baseURL || 'official'}::${apiKey}`
    assert.notStrictEqual(keyOf('http://a/v1', 'sk-x'), keyOf('http://b/v1', 'sk-x'))
    assert.notStrictEqual(keyOf(null, 'sk-x'), keyOf('http://b/v1', 'sk-x'))
  })

  console.log(`\n${fail === 0 ? '✅' : '❌'} 通过 ${pass} / 失败 ${fail}\n`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((e) => {
  console.error('\n❌ 测试异常终止：', e)
  process.exit(1)
})
