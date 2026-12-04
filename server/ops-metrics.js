'use strict'

/**
 * ops-metrics.js —— 轻量运行指标采集（请求量 / 错误率 / 延迟 / token）
 *
 * ===== 和 ops-alert.js 的分工 =====
 * ops-alert 解决「短时间内连续抛错要有人知道」——它只盯 error 事件，
 * 而且是纯计数阈值；它回答的是「有没有在炸」。
 * 本模块补的是「平时到底跑得怎么样」：每分钟请求量、错误率、P95 延迟、
 * 本轮 token 消耗——回答「慢不慢、贵不贵、趋势如何」。
 * 两者共用同一条告警出口：指标越线时调 noteError()，自动走 ops-alert 的
 * 窗口 / 冷却 / webhook 签名那套逻辑，不另建第二条告警通道。
 *
 * ===== 为什么不引 prometheus-client =====
 * 单机 SQLite 私有化部署，没有 Prometheus 抓取端；引一个库换来的只是一堆
 * 没人抓的 counter。这里用固定长度环形缓冲（默认 2000 条）做滑动窗口，
 * 惰性清理、无定时器、无依赖、进程重启归零——符合「看当前一段时间」的语义。
 * 真上了多实例再换成 prom-client + Pushgateway，调用面只有 noteRequest/getSnapshot。
 *
 * ===== 中间件挂载位置 =====
 * index.js 里 attachSecurity(app) 之后、requireAuth 之前挂 attachMetrics(app)，
 * 这样 401/404 这类「没进业务路由就结束」的请求也能统计到——
 * 恰恰是这类请求最值得盯（密钥批量失效时 401 会先涨）。
 */
/**
 * 告警出口可注入：默认是 ops-alert 的 noteError（复用窗口/冷却/签名 webhook 那套），
 * 单测时注入 spy 即可断言「越线时确实报了」，不用 mock CJS 模块的 require。
 */
let alertSink = (message, ctx) => require('./ops-alert').noteError(message, ctx)
function setAlertSink(fn) { alertSink = typeof fn === 'function' ? fn : null }

const BUCKET_MS = 60 * 1000                                       // 1 分钟一个桶
const WINDOW_MS = 15 * BUCKET_MS                                   // 保留 15 分钟，够看趋势又不膨胀
const MAX_SAMPLES = Math.max(100, Number(process.env.OPS_METRIC_SAMPLES || 2000))
const SLOW_MS = Math.max(1, Number(process.env.OPS_SLOW_MS || 5000))       // 单次请求超过 5s 记一次慢请求
const ERROR_RATE_ALERT = Math.min(1, Math.max(0, Number(process.env.OPS_ERROR_RATE_ALERT ?? 0.2))) // 20% 错误率越线
const MIN_REQUESTS_ALERT = Math.max(1, Number(process.env.OPS_MIN_REQUESTS_ALERT || 10))          // 至少 10 个请求才判，防 1/1=100% 误报
const SLOW_RATIO_ALERT = Math.min(1, Math.max(0, Number(process.env.OPS_SLOW_RATIO_ALERT ?? 0.3))) // 30% 慢请求越线

/** 样本 [{at, status, durationMs, path, tokens}]；数组当环形缓冲用，超长砍掉最旧的 */
let samples = []
/** 告警去重：同一类告警在冷却期内不重复 noteError（ops-alert 自己也有冷却，这里再挡一层防刷计数） */
const lastAlertAt = new Map()
const ALERT_COOLDOWN_MS = Math.max(1, Number(process.env.OPS_ALERT_COOLDOWN_MS || 10 * 60 * 1000))
/** 静态资源 / 健康检查不算业务请求：它们会把 QPS 冲得很好看，却和模型成本无关 */
const SILENT_PATHS = /^\/(api\/health|api\/branding|favicon\.ico|assets\/|static\/)/

function now() { return Date.now() }

/** 惰性丢弃窗口外样本；返回传入的时间戳（getSnapshot 要用它打快照时间） */
function prune(ts = now()) {
  if (samples.length && ts - samples[0].at > WINDOW_MS) {
    samples = samples.filter(s => ts - s.at <= WINDOW_MS)
  }
  return ts
}

/**
 * 记一次 HTTP 请求。由 Express 中间件在 res.finish 时调用。
 * @param {{method:string,path:string,status:number,durationMs:number,tokens?:number}} req
 */
function noteRequest({ method, path, status, durationMs, tokens = 0 } = {}) {
  const ts = now()
  samples.push({
    at: ts,
    method: method || 'GET',
    path: String(path || '').slice(0, 120),
    status: Number(status) || 0,
    durationMs: Math.max(0, Number(durationMs) || 0),
    tokens: Math.max(0, Number(tokens) || 0)
  })
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES)
  prune(ts)
}

/**
 * 记本轮模型 token（从 /agui 的 usage 事件回调里拿，不解析 SSE 正文）。
 * 单独留一个入口是为了将来即便不经过 HTTP 中间件（后台任务）也能记账。
 */
function noteTokens(tokens) {
  const n = Math.max(0, Number(tokens) || 0)
  if (!n || !samples.length) return
  // 归到最近一条业务请求上：同一个 run 里 usage 事件一定紧跟请求
  samples[samples.length - 1].tokens += n
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1))
  return sorted[idx]
}

/** 一分钟一桶的请求量，给「趋势是否平稳」看，键是桶起始毫秒 */
function buildBuckets(ts) {
  const buckets = new Map()
  for (const s of samples) {
    const key = Math.floor(s.at / BUCKET_MS) * BUCKET_MS
    const b = buckets.get(key) || { requests: 0, errors: 0, slow: 0, tokens: 0 }
    b.requests++
    if (s.status >= 500) b.errors++
    if (s.durationMs > SLOW_MS) b.slow++
    b.tokens += s.tokens
    buckets.set(key, b)
  }
  return [...buckets.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([at, v]) => ({ at: new Date(at).toISOString(), ...v }))
}

/**
 * 快照：总额 + 分位数 + 按状态分布 + 分钟桶 + 最慢的几条路径。
 * 状态分 2xx/4xx/5xx 三档即可——4xx 是「用户用错」，5xx 才是「我们坏了」，
 * 混在一起算错误率会让一次密钥泄露的 401 洪流掩盖真实的 500。
 */
function getSnapshot() {
  const ts = prune(), window = []
  for (const s of samples) {
    if (SILENT_PATHS.test(s.path)) continue
    window.push(s)
  }
  const durations = window.map(s => s.durationMs).sort((a, b) => a - b)
  const byStatus = { '2xx': 0, '3xx': 0, '4xx': 0, '5xx': 0 }
  let errors5xx = 0, slow = 0, tokens = 0
  const byPath = new Map()
  for (const s of window) {
    const k = Math.floor(s.status / 100) + 'xx'
    if (k in byStatus) byStatus[k]++
    if (s.status >= 500) errors5xx++
    if (s.durationMs > SLOW_MS) slow++
    tokens += s.tokens
    const p = byPath.get(s.path) || { requests: 0, errors: 0, totalMs: 0, maxMs: 0 }
    p.requests++
    if (s.status >= 500) p.errors++
    p.totalMs += s.durationMs
    p.maxMs = Math.max(p.maxMs, s.durationMs)
    byPath.set(s.path, p)
  }
  const total = window.length
  const slowest = [...byPath.entries()]
    .map(([path, v]) => ({ path, requests: v.requests, errors: v.errors, avgMs: Math.round(v.totalMs / v.requests), maxMs: Math.round(v.maxMs) }))
    .sort((a, b) => b.avgMs - a.avgMs).slice(0, 10)
  return {
    ok: true,
    windowMs: WINDOW_MS,
    bucketMs: BUCKET_MS,
    sampledAt: new Date(ts).toISOString(),
    total,
    byStatus,
    errors5xx,
    errorRate: total ? Number((errors5xx / total).toFixed(4)) : 0,
    slowRequests: slow,
    slowMs: SLOW_MS,
    latency: {
      p50: Math.round(percentile(durations, 0.5)),
      p95: Math.round(percentile(durations, 0.95)),
      p99: Math.round(percentile(durations, 0.99)),
      max: durations.length ? Math.round(durations[durations.length - 1]) : 0
    },
    tokens,
    buckets: buildBuckets(ts),
    slowest
  }
}

/**
 * 阈值判定：错误率 / 慢请求比例越线就借 ops-alert 发一次告警。
 * 两个防线防误报：① 样本量不足不判（10 个请求里 2 个 500 不代表系统在炸）；
 * ② 同类告警 10 分钟内只发一次——ops-alert 自己有冷却，这里再挡一层是为了
 *    不让「每次请求都判定」把 ops-alert 的窗口计数刷满、掩盖真正的 error 事件。
 */
function checkThresholds() {
  const snap = getSnapshot()
  const fired = []
  if (snap.total >= MIN_REQUESTS_ALERT) {
    if (snap.errorRate >= ERROR_RATE_ALERT) fired.push(['error-rate', `5xx 错误率 ${(snap.errorRate * 100).toFixed(0)}%（${snap.errors5xx}/${snap.total}）超过 ${(ERROR_RATE_ALERT * 100).toFixed(0)}%`])
    const slowRatio = snap.slowRequests / snap.total
    if (slowRatio >= SLOW_RATIO_ALERT) fired.push(['slow-ratio', `慢请求占比 ${(slowRatio * 100).toFixed(0)}%（>${SLOW_MS}ms）超过 ${(SLOW_RATIO_ALERT * 100).toFixed(0)}%`])
  }
  const ts = now()
  for (const [kind, message] of fired) {
    if (ts - (lastAlertAt.get(kind) || 0) < ALERT_COOLDOWN_MS) continue
    lastAlertAt.set(kind, ts)
    if (alertSink) alertSink(message, { source: `metrics.${kind}` })
  }
  return fired.map(([kind]) => kind)
}

/**
 * Express 中间件：挂在最前面（requireAuth 之前），用 res.on('finish') 在响应写完时记账。
 * 用 finish 而不是 next() 前后包一层，是为了拿到真实 status 和总耗时（含流式输出）。
 * 排除静态资源：它们会把 QPS 冲高却没有业务含义；健康检查单独留给 /api/health。
 */
function attachMetrics(app) {
  app.use((req, res, next) => {
    const started = Date.now()
    res.once('finish', () => {
      if (SILENT_PATHS.test(req.path || '')) return
      noteRequest({
        method: req.method,
        path: req.path || '',
        status: res.statusCode,
        durationMs: Date.now() - started
      })
      // 判定放在请求结束时做：不需要定时器， naturally 跟着流量走
      checkThresholds()
    })
    next()
  })
}

/** 测试用：清空内存状态，避免用例之间互相污染 */
function reset() {
  samples = []
  lastAlertAt.clear()
}

module.exports = {
  attachMetrics, noteRequest, noteTokens, getSnapshot, checkThresholds, reset, setAlertSink,
  BUCKET_MS, WINDOW_MS, SLOW_MS
}
