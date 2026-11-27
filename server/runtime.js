/**
 * runtime.js —— 请求 ID、就绪状态与优雅关闭
 *
 * ===== 三个问题一次解决 =====
 * ① 排查故障时「日志里这一行属于哪个请求」全靠时间戳猜 → 用 AsyncLocalStorage
 *    给每个请求发一个 id，日志自动带上，响应头也回给浏览器，前端报错能直接贴给后端。
 * ② pm2 restart / Railway 换版本时，正在流式回答的连接被直接掐断，
 *    甚至可能留下半截 run → 关停前先停止接新请求，等活跃响应结束再退出。
 * ③ 健康检查只会说「进程活着」，但 embedding 模型没加载完时其实还不能干活
 *    → ready 状态区分「活着」与「能接客」。
 *
 * ===== 为什么用 AsyncLocalStorage 而不是 req 上挂字段 =====
 * log.info() 是全局函数，拿不到 req。ALS 让同一条异步调用链上的所有日志
 * 自动读到当前请求 id，业务代码一行都不用改。Node 22 原生支持，零依赖。
 */
const { AsyncLocalStorage } = require('node:async_hooks')
const { randomUUID } = require('node:crypto')

const storage = new AsyncLocalStorage()
let ready = false // listen 回调里置 true，开始关停时置 false
let shuttingDown = false
let activeRequests = 0 // 活跃响应数：SSE 长连接会一直算在内，正是关停时要等的
let shutdownTimer = null

/** 取当前异步链上的请求 id；不在请求上下文里（如启动期日志）返回 undefined */
function getRequestId() {
  return storage.getStore()?.requestId
}

/**
 * 取当前异步链上的完整上下文。
 *
 * ===== 为什么要有这个（而不是只用 req.user）=====
 * 业务代码里大量函数需要"当前是谁"：记忆读写按 userId 隔离数据、审计记 actor、
 * 配额按用户计、向量检索按 userId 圈定可见范围。这些函数往往在调用链深处
 * （工具执行 → 记忆判定 → 向量检索），要拿到 userId 只有两条路：
 *   ① 层层传参 —— 每加一层调用就要改一次签名；工具链一深就记不住漏传。
 *      更糟的是漏传不报错，只会让 A 用户读到 B 用户的记忆（数据越权，最难查）。
 *   ② 从异步上下文里取 —— 不用改任何函数签名。
 *
 * AsyncLocalStorage 就是第二条路：store 跟着异步调用链自动传递，
 * 过了 setTimeout / Promise.then / await 之后仍然读得到。
 *
 * 注意它**不是**替代 req.user：req.user 是 HTTP 层的请求对象，
 * 一旦离开 HTTP 上下文（MCP 工具、后台任务、定时器回调）就没了；
 * ALS 上下文只要 run() 的作用域还在就一直有效。
 *
 * @returns {object} 当前上下文（不在上下文中时返回空对象）
 */
function getContext() {
  return storage.getStore() || {}
}

/**
 * 取当前用户 id；不在请求上下文里返回 undefined。
 * @returns {string|undefined}
 */
function getUserId() {
  return storage.getStore()?.userId
}

/**
 * 给当前上下文补充字段（浅合并）。
 *
 * 典型用法：鉴权中间件确定身份后调用 setContext({ userId, username, role })，
 * 让后续所有异步调用都能读到，不用层层传参。
 *
 * ===== 为什么用「可变的 store 对象」而不是每次 run() 新开一个 =====
 * ALS 的 store 在 run() 作用域内是同一个对象引用。直接改它的属性，
 * 后续所有异步调用（setTimeout / Promise 链）读到的都是修改后的值——
 * 因为它们共享同一个引用。
 * 若 setContext 时重新 run() 一个新 store，已经在飞的异步任务仍指向旧 store，
 * 就会出现"身份改了但旧任务读到旧身份"的竞态。
 *
 * @param {object} patch 要合并的字段
 */
function setContext(patch) {
  const store = storage.getStore()
  if (!store) return // 不在请求上下文里（例如后台定时任务里误调用），忽略
  Object.assign(store, patch)
}

/**
 * 在指定的异步上下文里跑一段逻辑，结束后自动恢复。
 *
 * ===== 和 setContext 的区别 =====
 * setContext 改的是「已有 store」——请求中间件里用，因为已经在 storage.run() 作用域内。
 * runWithContext 是「新开一个作用域」——给脚本/测试/后台任务用，它们一开始不在任何
 * AsyncLocalStorage 作用域里，setContext 会静默失效（store 是 undefined）。
 * 多租户的 runWithTenant 就靠这个在测试脚本里切换租户：
 *   await runWithContext({ tenantId: 'acme' }, async () => { ... db.prepare(...) ... })
 * 作用域内所有 await / then / setTimeout 都继承这个 tenantId，函数一返回自动恢复。
 */
function runWithContext(patch, fn) {
  return storage.run({ ...(storage.getStore() || {}), ...patch }, fn)
}

function isReady() { return ready && !shuttingDown }
function isShuttingDown() { return shuttingDown }
function getActiveRequests() { return activeRequests }

/**
 * 请求 ID + 活跃连接计数。必须挂在所有路由（含静态资源、健康检查）之前。
 * 复用客户端传来的 X-Request-Id 便于跨服务串联，但做格式白名单防止注入超长/换行头。
 */
function attachRequestContext(app) {
  app.use((req, res, next) => {
    const incoming = String(req.headers['x-request-id'] || '')
    const requestId = /^[A-Za-z0-9._-]{1,64}$/.test(incoming) ? incoming : randomUUID()
    res.setHeader('X-Request-Id', requestId) // 前端拿到后可在错误提示里显示，便于报障

    activeRequests++
    let counted = false
    const done = () => {
      if (counted) return
      counted = true
      activeRequests--
    }
    // finish = 正常结束；close = 客户端断开 / 被中断。两者都要减，否则关停会一直等
    res.once('finish', done)
    res.once('close', done)

    storage.run({ requestId }, next)
  })
}

function markReady() { ready = true }

/**
 * 优雅关闭： Railway / pm2 发 SIGTERM 时给一次「把活干完」的机会。
 *
 * 顺序是硬要求：
 *   1. ready=false → 健康检查开始返回 503，负载均衡/平台不再把新流量打过来；
 *   2. server.close() → 停止 accept 新连接（已建立的连接继续跑完）；
 *   3. 等活跃响应归零，最多等 SHUTDOWN_TIMEOUT_MS（默认 20 秒，SSE 一轮通常够）；
 *   4. 关数据库（WAL 正常落盘）后退出。
 * 最后挂一个绝对超时兜底：万一有连接卡死，也不能让平台等到超时强杀（强杀会丢日志）。
 */
function attachGraceful(server, { timeoutMs = Number(process.env.SHUTDOWN_TIMEOUT_MS || 20000) } = {}) {
  let closing = false
  const shutdown = signal => {
    if (closing) return // 平台可能连发两次 SIGTERM，只处理第一次
    closing = true
    shuttingDown = true
    ready = false
    const log = require('./logger').log // 延迟 require：避免与 logger 形成加载循环
    log.info('[runtime] 收到关停信号，停止接新请求', { signal, activeRequests })

    server.close(() => log.info('[runtime] 所有连接已关闭'))
    // 超过 timeout 还没关完就强制退出：宁可掐断一个卡死的流，也不能让进程变成僵尸
    shutdownTimer = setTimeout(() => {
      log.warn('[runtime] 关停超时，强制退出', { activeRequests })
      finish(1)
    }, timeoutMs)
    shutdownTimer.unref()

    // activeRequests 归零即收尾； SSE 长连接结束时 finish 事件会触发这里的检查
    const poll = setInterval(() => {
      if (activeRequests === 0) {
        clearInterval(poll)
        log.info('[runtime] 活跃响应已全部结束', { signal })
        finish(0)
      }
    }, 200)
    poll.unref()
  }

  let finished = false
  const finish = code => {
    if (finished) return
    finished = true
    if (shutdownTimer) clearTimeout(shutdownTimer)
    try {
      // 回收 embedding worker：它会持有模型内存，不回收等于把内存留给操作系统慢慢回收。
      // 放在 db.close() 之前——两者互不依赖，先收 worker 再关库。
      require('./embedding-pool').terminate?.()
    } catch { /* worker 回收失败不影响退出 */ }
    try {
      // db.close() 让 WAL 正常 checkpoint；失败也不能阻止退出
      require('./db').close?.()
    } catch { /* 关库失败不影响退出 */ }
    process.exit(code)
  }

  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  // 未捕获异常：记一条日志再退出，交给平台重启。注意不要「吞掉」异常继续跑，
  // 那会留下状态半残的进程，比重启危险得多。
  process.on('uncaughtException', err => {
    require('./logger').log.error('[runtime] 未捕获异常', { message: err.message, stack: err.stack })
    process.exit(1)
  })
  process.on('unhandledRejection', reason => {
    require('./logger').log.error('[runtime] 未处理的 Promise 拒绝', { reason: String(reason) })
  })
}

module.exports = {
  getRequestId, isReady, isShuttingDown, getActiveRequests,
  attachRequestContext, attachGraceful, markReady,
  // 异步上下文：requestId 之外还能携带 userId 等横切信息
  getContext, getUserId, setContext, runWithContext
}
