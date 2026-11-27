/**
 * embedding-worker.js —— 在 worker_threads 里跑本地 embedding 推理
 *
 * ===== 为什么要独立进程（worker 线程）=====
 * @xenova/transformers 在 Node 下走 onnxruntime-node，其 session.run() 是**同步**的。
 * `await extractor(...)` 只是把同步结果包进 Promise——await 前后并没有真正让出事件循环，
 * 主线程在这段时间完全不处理任何事件（HTTP 请求、SSE 心跳、定时器全部排队）。
 *
 * 实测（server/eval/probe-embedding-blocking.cjs，bge-small-zh-v1.5）：
 *   基线 event loop lag p99 = 3ms
 *   单条推理 5ms      → lag 无明显变化（检索场景无所谓）
 *   50 段批量 219ms  → lag 峰值 209ms
 *   200 段批量 820ms → lag 峰值 810ms
 * 也就是说：一次文档入库会把整个进程堵住 0.2~0.8 秒，期间所有并发请求一起卡。
 * 放进 worker 后，主线程只负责收发消息，推理在另一个线程跑，事件循环始终可用。
 *
 * ===== 为什么不是 child_process.fork =====
 * ① worker_threads 共享进程内存，模型句柄不用跨进程序列化；
 * ② 同进程内创建/销毁开销小得多（几十微秒级 vs 进程启动的几十毫秒级）；
 * ③ 消息通道是结构化克隆（postMessage），不用自己写 JSON 协议。
 *
 * ===== 协议 =====
 * 主线程 → worker：{ id, type, payload }
 *   type: 'embed' | 'embedBatch' | 'warmup'
 * worker → 主线程：{ id, ok, result } 或 { id, ok:false, error }
 *
 * ===== 一个 worker 还是多个 =====
 * 默认 1 个。bge-small 模型很小，单条推理只有 5ms，一个 worker 的吞吐已经足够
 * （每秒 200 次）。真正耗时的批量场景是串行任务，拆多个 worker 收益有限，
 * 反而每个 worker 都要独立加载一份模型（几百 MB 内存）。需要更高吞吐时
 * 用 EMBEDDING_WORKERS 环境变量调大即可。
 *
 * ===== 空闲自毁：为什么 worker 要能自己退出 =====
 * Node 的 Worker 只要主线程上挂了 `worker.on('message')`，就会建立一个活跃的
 * MessagePort 持有事件循环——**worker.unref() 抵消不掉它**（实测 Node 22：
 * unref + 无 message listener → 进程能退出；unref + 有 message listener → 永远不退出）。
 *
 * 后果很实际：CLI 工具（eval/ingest-corpus.js）、测试脚本用完 embedding 后
 * 会挂住不退出，CI 一直等到超时。
 *
 * 所以这里让 worker **空闲一段时间后自己退出**（idle timeout），
 * 主线程下次用到时重建。空闲时长由主线程按"这个 worker 忙不忙"动态决定：
 * 干过活的 worker 给长超时（高频服务几乎不重建），一直闲着的给短超时。
 *
 * 注意 worker 内部的 setTimeout 本身也持有 worker 的事件循环——这正是我们要的：
 * 只要定时器在，worker 就活着；定时器到期，worker 才真正退出。
 */
const { parentPort, workerData } = require('node:worker_threads')
const { pipeline, env } = require('@xenova/transformers')

// 模型缓存目录与镜像源必须与主线程一致：
// 不一致的话 worker 会重新下载一份模型（几百 MB + 冷启动超时）。
if (workerData?.remoteHost) env.remoteHost = workerData.remoteHost
if (workerData?.cacheDir) env.cacheDir = workerData.cacheDir
// 离线优先：worker 是独立线程、有自己的 env 单例，必须单独设一次 allowRemoteModels。
// 默认 false —— 即使主线程漏判，worker 也绝不会现场下载几百 MB 卡住请求。
// 只有主线程显式允许下载（本地开发/构建机）时才放行。
env.allowRemoteModels = workerData?.allowDownload === true
env.allowLocalModels = true

const MODEL = workerData?.model || 'Xenova/bge-small-zh-v1.5'

let extractorPromise = null
let idleTimer = null // 空闲退出定时器

/**
 * 懒加载特征提取器：worker 起来后第一次用到才加载。
 * 不用 'ready' 事件提前加载，是因为服务可能永远不调用 embedding
 * （纯聊天场景），白占几百 MB 内存不划算。预热由主线程显式发 warmup 触发。
 */
function getExtractor() {
  if (!extractorPromise) {
    extractorPromise = pipeline('feature-extraction', MODEL).catch(err => {
      extractorPromise = null // 加载失败清空，允许下次重试
      throw new Error(`本地 embedding 模型加载失败（${MODEL}）：${err.message}`)
    })
  }
  return extractorPromise
}

/**
 * 单条推理。
 * @param {string} text
 * @returns {Promise<number[]>} L2 归一化后的向量
 */
async function embed(text) {
  if (!text) throw new Error('embedding 输入文本不能为空')
  const extractor = await getExtractor()
  const output = await extractor(text, { pooling: 'mean', normalize: true })
  return Array.from(output.data)
}

/**
 * 批量推理。
 *
 * 为什么不在 worker 里做真批处理（一次 session.run 吃 N 条）：
 * transformers.js 的 feature-extraction pipeline 本身支持数组输入，内部会
 * 逐条调 session.run。我们保持与主线程原实现**完全一致**的调用方式，
 * 确保降级路径（worker 挂了就回主线程跑）产出的向量完全一致——
 * 如果两边算法有细微差别，同一条内容在两条路径下会得到不同向量，
 * 检索结果就会飘，那种 bug 极难排查。
 *
 * @param {string[]} texts
 * @returns {Promise<number[][]>}
 */
async function embedBatch(texts) {
  if (!Array.isArray(texts) || texts.length === 0) return []
  const extractor = await getExtractor()
  const output = await extractor(texts, { pooling: 'mean', normalize: true })
  const dim = output.dims[output.dims.length - 1]
  return texts.map((_, i) => Array.from(output.data.slice(i * dim, (i + 1) * dim)))
}

parentPort.on('message', async msg => {
  const { id, type, payload } = msg || {}
  try {
    let result
    if (type === 'embed') result = await embed(payload)
    else if (type === 'embedBatch') result = await embedBatch(payload)
    else if (type === 'warmup') {
      await getExtractor()
      result = true
    } else {
      throw new Error(`未知的任务类型：${type}`)
    }
    parentPort.postMessage({ id, ok: true, result })
  } catch (err) {
    // 把错误回传给主线程，由主线程决定是否降级到同步执行
    parentPort.postMessage({ id, ok: false, error: err?.message || String(err) })
  }
  // 任务处理完（包括失败）都重置空闲计时器
  scheduleIdleExit()
})

/**
 * 空闲退出：定时器到期且期间没有新任务 → 自己退出，让主进程能正常结束。
 * 退出前先通知主线程"这是主动退出"，主线程据此区分故障与正常回收。
 */
function scheduleIdleExit() {
  if (idleTimer) clearTimeout(idleTimer)
  const idleMs = Number(workerData?.idleMs || 30000)
  if (!idleMs || idleMs <= 0) return // 0 = 永不自动退出（常驻模式）
  idleTimer = setTimeout(() => {
    // 先通知再退出：postMessage 是异步的，直接 exit 可能消息发不出去。
    // 这里用 setImmediate 留一个微任务窗口把消息冲出去。
    try {
      parentPort.postMessage({ id: '__idle_exit__', ok: true, result: true })
    } catch { /* 通道已断，忽略 */ }
    setImmediate(() => process.exit(0))
  }, idleMs)
  // 不 unref：这个定时器就是要让 worker 保持存活到超时
}

// 告诉主线程"我起来了"，但**不代表模型已加载**（模型是懒加载的）。
// 主线程据此认为通道已建立，可以开始派任务。
parentPort.postMessage({ id: '__ready__', ok: true, result: true })

// 首次也排一个空闲计时器：worker 启动后如果一直没人用，它会自己退出。
scheduleIdleExit()
