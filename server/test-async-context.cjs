/**
 * test-async-context.cjs —— 验证 AsyncLocalStorage 请求上下文
 *
 * 用法：node test-async-context.cjs
 *
 * ===== 测什么 =====
 * ① 上下文能穿透 await / setTimeout / Promise 链（这是 ALS 的基本盘）
 * ② **并发请求不串号**——这是最关键的一条：
 *    两个请求的用户身份不同，如果 A 的异步任务读到了 B 的 userId，
 *    那是数据越权（A 能看到 B 的记忆）。这类 bug 不报错，只会安静地出错。
 * ③ 身份在鉴权后写入上下文，深层函数不用层层传参也能读到
 * ④ 不在请求上下文里时返回 undefined（启动期日志、后台任务不报错）
 */
const assert = require('node:assert')

const runtime = require('./runtime')

let pass = 0
let fail = 0

function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) {
    pass++
    console.log(`  ✓ ${name}`)
  } else {
    fail++
    console.log(`  ✗ ${name}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
  }
}

function section(title) {
  console.log(`\n【${title}】`)
}

/** 模拟一个"深层业务函数"：不接收任何参数，靠上下文拿身份 */
function deepBusinessFunction() {
  return runtime.getUserId()
}

/** 模拟穿过多个 await 之后的读取 */
async function throughAwaits(userId) {
  await new Promise(r => setTimeout(r, 1))
  await Promise.resolve()
  return runtime.getUserId()
}

/** 模拟 SSE 长连接：定时器里持续读上下文（最考验上下文稳定性） */
async function longRunningStream(userId, ticks = 5) {
  const seen = []
  for (let i = 0; i < ticks; i++) {
    await new Promise(r => setTimeout(r, 2))
    seen.push(runtime.getUserId())
  }
  return seen
}

async function main() {
  console.log('===== AsyncLocalStorage 请求上下文测试 =====\n')

  section('1. 上下文基本读写')
  {
    const seen = await runtime.storageProbe
      ? null
      : null
    // 直接用 run 作用域验证
    await new Promise((resolve) => {
      runtime.getContext()
      resolve()
    })
    // 没有 run() 时应该拿不到
    check('不在上下文里 getUserId 返回 undefined', runtime.getUserId(), undefined)
    check('不在上下文里 getContext 返回空对象', runtime.getContext(), {})
    check('不在上下文里 getRequestId 返回 undefined', runtime.getRequestId(), undefined)
  }

  section('2. 上下文穿透 await / setTimeout / Promise 链')
  {
    // 用 attachRequestContext 的内部机制模拟：这里直接用 ALS 的 run
    const { AsyncLocalStorage } = require('node:async_hooks')
    // runtime 内部的 storage 不导出，所以用一个等价的验证路径：
    // 挂一个假的 express app，走 attachRequestContext
    const fakeApp = { use: (fn) => { fakeApp._mw = fn } }
    runtime.attachRequestContext(fakeApp)
    const mw = fakeApp._mw

    // 模拟一个 Express 请求
    const req = { headers: { 'x-request-id': 'test-req-001' } }
    const res = {
      _headers: {},
      setHeader(k, v) { this._headers[k] = v },
      once() {}
    }
    let nextCalled = false

    await new Promise((resolve) => {
      mw(req, res, () => {
        nextCalled = true
        // 在 next 回调里（也就是"请求处理中"）读上下文
        check('请求处理中能读到 requestId', runtime.getRequestId(), 'test-req-001')
        check('响应头带 X-Request-Id', res._headers['X-Request-Id'], 'test-req-001')
        resolve()
      })
    })
    check('next 被调用', nextCalled, true)

    // 此时已离开 run 作用域
    check('离开作用域后 requestId 不可见', runtime.getRequestId(), undefined)
  }

  section('3. 身份发布后可被深层函数读取（不用层层传参）')
  {
    const fakeApp = { use: (fn) => { fakeApp._mw = fn } }
    runtime.attachRequestContext(fakeApp)
    const mw = fakeApp._mw
    const req = { headers: {} }
    const res = { _headers: {}, setHeader() {}, once() {} }

    await new Promise((resolve) => {
      mw(req, res, async () => {
        // 模拟鉴权中间件发布身份
        runtime.setContext({ userId: 'user_abc', username: 'alice', role: 'user' })

        // 深层函数：不接收参数，靠上下文拿
        check('深层函数直接读到 userId', deepBusinessFunction(), 'user_abc')

        // 穿透 await 链
        check('穿透 await 链仍能读到', await throughAwaits('user_abc'), 'user_abc')

        // 长连接里持续读
        const seen = await longRunningStream('user_abc', 5)
        check('长连接 5 次读取全部一致', seen, ['user_abc', 'user_abc', 'user_abc', 'user_abc', 'user_abc'])

        resolve()
      })
    })
  }

  section('4. 并发请求不串号（最关键：数据越权防线）')
  {
    const fakeApp = { use: (fn) => { fakeApp._mw = fn } }
    runtime.attachRequestContext(fakeApp)
    const mw = fakeApp._mw

    const users = [
      { id: 'user_alice', delay: 30 },
      { id: 'user_bob', delay: 10 },
      { id: 'user_carol', delay: 20 },
      { id: 'user_dave', delay: 5 }
    ]

    const results = await Promise.all(users.map(u => new Promise((resolve) => {
      const req = { headers: { 'x-request-id': `req-${u.id}` } }
      const res = { _headers: {}, setHeader() {}, once() {} }
      mw(req, res, async () => {
        runtime.setContext({ userId: u.id })
        // 每个请求"工作"不同长度，模拟真实的耗时差异
        await new Promise(r => setTimeout(r, u.delay))
        // 在异步链深处读身份
        const seen = await longRunningStream(u.id, 3)
        resolve({ expected: u.id, seen, requestId: runtime.getRequestId() })
      })
    })))

    let allOk = true
    for (const r of results) {
      const ok = r.seen.every(s => s === r.expected) && r.requestId === `req-${r.expected}`
      if (!ok) allOk = false
      console.log(`    ${r.expected} → 读到 ${JSON.stringify(r.seen)}（requestId=${r.requestId}）`)
    }
    check('4 个并发请求的身份全程未串号', allOk, true)
  }

  section('5. 上下文不可用时安全降级')
  {
    check('无上下文时 setContext 不抛错', (() => {
      try { runtime.setContext({ userId: 'x' }); return true } catch { return false }
    })(), true)
    check('无上下文时 getUserId 仍为 undefined', runtime.getUserId(), undefined)
  }

  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`)
  process.exit(fail ? 1 : 0)
}

main().catch(err => {
  console.error('测试异常：', err)
  process.exit(1)
})
