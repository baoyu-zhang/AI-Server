/**
 * embedding-pool.js —— 管理 embedding worker 的生命周期与任务分发
 *
 * ===== 职责边界 =====
 * 这个模块只做三件事：
 *   ① 起/停 worker（懒启动、进程退出时回收）
 *   ② 把推理请求派给 worker，收到结果后 resolve 调用方
 *   ③ worker 出问题时**降级**——回主线程同步执行，保证功能不中断
 *
 * 它不做的事：不关心向量长什么样、不关心检索逻辑。
 * 这些仍在 rag-vector.js 里，两边通过 getEmbedding/getEmbeddings 对接，
 * 调用方代码一行都不用改。
 *
 * ===== 为什么要做降级，而不是直接抛错 =====
 * worker 是一种优化，不是功能依赖。如果 worker 挂了（模型文件损坏、内存不足、
 * 平台限制线程数），正确的行为是**退回原来的主线程同步推理**——
 * 慢一点，但功能正常。如果直接抛错，embedding 一坏整个检索链路全废，
 * 属于把一个局部故障放大成全局故障。
 *
 * ===== 崩溃恢复 =====
 * worker 崩溃（OOM、模型文件损坏导致 native 崩溃）时，'exit' 事件触发，
 * 这里把 pending 任务全部 reject 并清空 worker。下一次调用会重新拉起 worker。
 * 连续失败多次后永久关闭 worker 通道，全部走降级路径——
 * 避免"启动就崩 → 重启 → 又崩"的无限循环把 CPU 打满。
 */
const path = require('node:path')
const { Worker } = require('node:worker_threads')

const WORKER_PATH = path.join(__dirname, 'embedding-worker.js')

/** 单个任务的最长等待时间：worker 卡死时不能让请求永远挂着 */
const TASK_TIMEOUT_MS = Number(process.env.EMBEDDING_TASK_TIMEOUT_MS || 60000)

/** 连续失败多少次后永久放弃 worker 通道，全走降级 */
const MAX_CONSECUTIVE_FAILURES = 3

/** 状态 */
let worker = null
let nextId = 1
let consecutiveFailures = 0
let permanentlyDisabled = false
const pending = new Map() // id -> { resolve, reject, timer }

/** 记录最近一次失败原因，用于日志与健康检查 */
let lastError = null

/**
 * 最近一次 worker 退出的原因：'idle'（空闲自回收）| 'crash'（意外退出）| 'intentional'（主动关闭）。
 *
 * 为什么需要：health 接口只看 workerAlive 会误判——worker 是懒启动 + 空闲回收的，
 * 平时 workerAlive:false 是正常态（下次调用秒重建），只有 crash 才需要人管。
 * 没有这个字段时，运维看到 false 要去翻日志才能确认是不是故障，属于自找的排障成本。
 */
let lastExitReason = null

/**
 * 自适应空闲超时：这个 worker 干过多少活，决定它空闲多久后该退出。
 *
 * ===== 为什么需要自适应 =====
 * 两种服务形态对"worker 何时回收"的诉求相反：
 *   · 高频服务（持续有检索）：worker 应该常驻。频繁重建 = 反复加载模型
 *     （每次 ~300ms + 几百 MB 内存分配），是纯浪费。
 *   · 低频/短命脚本（跑完就走）：worker 应该尽快退出，否则主进程永远不结束
 *     （Node 的 message listener 会一直持有事件循环，unref 抵消不掉）。
 *
 * 所以：干过 3 个以上任务的 worker 给长超时（BUSY_IDLE_MS），
 * 几乎没干活的给短超时（IDLE_MS）。这样高频服务几乎不重建，
 * 短命脚本几十秒内就能干净退出。
 */
const IDLE_MS = Number(process.env.EMBEDDING_IDLE_MS || 30000) // 空闲型 worker 的存活时间
const BUSY_IDLE_MS = Number(process.env.EMBEDDING_BUSY_IDLE_MS || 300000) // 干过活的 worker 的存活时间
const BUSY_THRESHOLD = 3 // 处理任务数超过这个值就算"忙"
let taskCount = 0 // 当前 worker 处理过的任务数

function log(...args) {
  try {
    require('./logger').log.info(...args)
  } catch {
    console.log(...args)
  }
}

/**
 * 拉起 worker（若未在运行）。
 * @returns {Worker|null} null 表示不可用（调用方应走降级）
 */
function ensureWorker() {
  if (permanentlyDisabled) return null
  if (worker) return worker

  try {
    const w = new Worker(WORKER_PATH, {
      workerData: {
        model: process.env.EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5',
        // 缓存目录与镜像源必须和主线程一致，否则 worker 会重下一份模型
        cacheDir: process.env.TRANSFORMERS_CACHE || require('./paths').PATHS.MODEL_CACHE_DIR || '',
        remoteHost: process.env.HF_ENDPOINT || 'https://hf-mirror.com/',
        // 离线优先：只有显式设 EMBEDDING_ALLOW_DOWNLOAD=1 才允许 worker 联网拉模型。
        // 默认 false，缺模型时 worker 立即失败 → 主线程降级 → bm25-only，不会卡在下载。
        allowDownload: process.env.EMBEDDING_ALLOW_DOWNLOAD === '1',
        // 空闲多久后 worker 自己退出：干过活的给长超时（高频服务不反复重建），
        // 没干活的给短超时（短命脚本能尽快干净退出）
        idleMs: taskCount >= BUSY_THRESHOLD ? BUSY_IDLE_MS : IDLE_MS
      },
      // 不继承主线程的 execArgv：主线程可能带了 --inspect 之类的调试参数，
      // worker 继承后会和主线程抢调试端口导致启动失败。
      execArgv: process.execArgv.filter(a => !a.startsWith('--inspect'))
    })
    worker = w
    taskCount = 0
    lastExitReason = null // 新 worker 已拉起，清除上一次的退出原因

    // ===== unref：让 worker 不再"持有"事件循环 =====
    // Node 的 Worker 默认会保持事件循环存活——只要 worker 还在跑，主进程就不退出。
    // 后果很实际：
    //   ① CLI 工具（backup.js / restore.js / eval 脚本）跑完卡住不退出；
    //   ② 测试脚本跑完挂着，CI 永远等超时；
    //   ③ 优雅关闭时 process.exit 之前被卡住。
    // 实测：不 unref 时，用过 embedding 的脚本 25 秒后仍未退出。
    //
    // unref() 后：worker 继续在后台跑、照样能收发消息，但不再阻止主进程退出。
    // 主进程真正退出时 worker 会被一起带走——这正是我们想要的。
    w.unref()

    worker.on('message', msg => {
      if (!msg || typeof msg !== 'object') return
      // '__ready__' 是 worker 的上线通知，不是任务结果
      if (msg.id === '__ready__') return
      // '__idle_exit__' 是 worker 空闲到点、主动退出的通知。
      // 它不是故障：worker 用完闲置一段时间后自己回收，让主进程能正常结束。
      if (msg.id === '__idle_exit__') {
        log('[embedding-pool] worker 空闲退出，下次调用时重建')
        return
      }
      const task = pending.get(msg.id)
      if (!task) return
      pending.delete(msg.id)
      if (task.timer) clearTimeout(task.timer)
      taskCount++
      if (msg.ok) task.resolve(msg.result)
      else task.reject(new Error(msg.error || 'worker 任务失败'))
    })

    worker.on('error', err => {
      lastError = err.message
      log('[embedding-pool] worker 异常：', err.message)
    })

    worker.on('exit', code => {
      // 主动 terminate 也会触发 exit。这里必须用**实例引用** w 判断，
      // 不能用模块级的 worker 变量——terminate() 里已经把 worker 置空了，
      // 用变量判断会把主动关闭误报成"意外退出"，让运维误判为故障。
      if (w.__intentional) {
        if (worker === w) worker = null
        lastExitReason = 'intentional'
        return
      }
      // code=0 且 code !== null 表示 worker 自己退出了（空闲回收）。
      // 这不是故障，不该打告警日志、更不该累加失败计数。
      if (code === 0) {
        if (worker === w) worker = null
        lastExitReason = 'idle'
        return
      }
      lastExitReason = 'crash'
      lastError = `worker 退出，code=${code}`
      log('[embedding-pool] worker 意外退出，code=' + code)
      if (worker === w) worker = null
      // 崩溃时挂起的任务必须 reject，否则调用方永远等不到结果
      const failed = [...pending.values()]
      pending.clear()
      for (const t of failed) {
        if (t.timer) clearTimeout(t.timer)
        t.reject(new Error('embedding worker 崩溃，任务未完成'))
      }
    })

    return worker
  } catch (err) {
    lastError = err.message
    consecutiveFailures++
    log('[embedding-pool] worker 启动失败：', err.message)
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      permanentlyDisabled = true
      log('[embedding-pool] 连续失败 %d 次，永久关闭 worker 通道，全部走主线程同步推理',
        consecutiveFailures)
    }
    return null
  }
}

/**
 * 派一个任务给 worker。
 * @param {'embed'|'embedBatch'|'warmup'} type
 * @param {any} payload
 * @returns {Promise<any>}
 */
function runTask(type, payload) {
  const w = ensureWorker()
  if (!w) return Promise.reject(new Error('embedding worker 不可用'))

  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id)
      // 超时说明 worker 卡住了：把它干掉，下次调用重建
      reject(new Error(`embedding worker 任务超时（${TASK_TIMEOUT_MS}ms）`))
      try { w.terminate() } catch { /* 已经死了就算了 */ }
    }, TASK_TIMEOUT_MS)
    timer.unref?.()

    pending.set(id, { resolve, reject, timer })
    try {
      w.postMessage({ id, type, payload })
    } catch (err) {
      pending.delete(id)
      clearTimeout(timer)
      reject(err)
    }
  })
}

/**
 * 在 worker 里执行，失败则降级到主线程。
 *
 * @param {'embed'|'embedBatch'|'warmup'} type
 * @param {any} payload
 * @param {() => Promise<any>} fallback 主线程同步执行的兜底实现
 * @returns {Promise<any>}
 */
async function runWithFallback(type, payload, fallback) {
  if (permanentlyDisabled) return fallback()
  try {
    const result = await runTask(type, payload)
    consecutiveFailures = 0
    return result
  } catch (err) {
    consecutiveFailures++
    lastError = err.message
    log('[embedding-pool] worker 任务失败，降级到主线程同步执行：', err.message)
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) {
      permanentlyDisabled = true
      log('[embedding-pool] 连续失败 %d 次，永久关闭 worker 通道', consecutiveFailures)
    }
    return fallback()
  }
}

/**
 * 预热 worker：提前把模型加载起来，避免第一个用户请求等几百毫秒。
 * 失败不致命——worker 起不来时会走降级路径。
 */
async function warmup() {
  if (permanentlyDisabled) return false
  try {
    await runWithFallback('warmup', null, async () => false)
    return true
  } catch {
    return false
  }
}

/** 回收 worker（进程退出时调用） */
function terminate() {
  if (worker) {
    worker.__intentional = true
    try { worker.terminate() } catch { /* ignore */ }
    worker = null
  }
  const failed = [...pending.values()]
  pending.clear()
  for (const t of failed) {
    if (t.timer) clearTimeout(t.timer)
    t.reject(new Error('embedding worker 已关闭'))
  }
}

// 进程即将退出时兜底回收 worker。
// 为什么需要：正常情况下 worker 会因空闲超时自己退出，这只是保险。
// beforeExit 在事件循环将要空时触发——此时 terminate 是安全的（不会再有任务进来）。
process.on('beforeExit', () => {
  if (worker) terminate()
})

/** 状态快照：给健康检查与日志用 */
function getStatus() {
  return {
    enabled: !permanentlyDisabled,
    workerAlive: !!worker,
    // workerAlive=false 时的补充说明：idle=空闲自回收（正常，下次调用重建）；
    // crash=意外退出（要看 lastError）；intentional=进程关闭中；null=从未启动过
    lastExitReason,
    pending: pending.size,
    consecutiveFailures,
    permanentlyDisabled,
    lastError
  }
}

module.exports = {
  runWithFallback,
  warmup,
  terminate,
  getStatus,
  WORKER_PATH
}
