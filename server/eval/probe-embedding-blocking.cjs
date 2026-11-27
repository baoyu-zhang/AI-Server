/**
 * probe-embedding-blocking.cjs —— 实测 embedding 推理对事件循环的影响
 *
 * 用法：node eval/probe-embedding-blocking.cjs
 *
 * ===== 要证明什么 =====
 * @xenova/transformers 在 Node 下走 onnxruntime-node，其 session.run() 是**同步**的。
 * `await extractor(...)` 只是把同步结果包进 Promise，await 前后并没有真正让出事件循环——
 * Promise 微任务在当前 tick 末尾执行，而同步推理发生在它之前，主线程在此期间完全不处理其他事件。
 *
 * 观测指标：event loop lag（定时器实际触发时刻 - 计划触发时刻）。
 * 健康的服务 lag 在个位数毫秒；出现上百毫秒的尖峰，说明主线程被同步计算堵住了。
 *
 * ===== 上一版探针的缺陷（已修）=====
 * 第一版用 setInterval 采样，且在 await 结束后立刻 clearInterval。
 * 单次推理只要 5ms < 10ms 采样间隔，定时器还没到期就被清掉 → count=0，
 * 看起来像"没影响"，其实是**根本没采到样**。
 * 修法：① 阻塞结束后额外等待一段"补采窗口"，让被推迟的定时器补上来；
 *      ② 改用递归 setTimeout，避免 clearInterval 吃掉未到期的采样；
 *      ③ 重点测批量场景（真实风险点在文档入库，不在单条检索）。
 */
const { performance } = require('node:perf_hooks')

/**
 * 采样 event loop lag：递归 setTimeout，计划间隔 10ms。
 * stop() 后再等 settleMs，让被阻塞推迟的定时器补上来（否则丢失的正是最关键的尖峰）。
 */
function startLagProbe(intervalMs = 10) {
  const samples = []
  let expected = performance.now() + intervalMs
  let stopped = false

  const tick = () => {
    if (stopped) return
    const now = performance.now()
    samples.push(now - expected)
    expected = now + intervalMs
    setTimeout(tick, intervalMs)
  }
  setTimeout(tick, intervalMs)

  return {
    samples,
    async stop(settleMs = 300) {
      await new Promise(r => setTimeout(r, settleMs)) // 补采窗口：让推迟的定时器全部触发
      stopped = true
      return samples
    }
  }
}

function summarize(label, samples) {
  if (!samples.length) return { label, count: 0, note: '无采样' }
  const sorted = [...samples].sort((a, b) => a - b)
  const q = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]
  return {
    label,
    count: samples.length,
    max: Math.round(samples.reduce((a, b) => Math.max(a, b), 0)),
    p50: Math.round(q(0.5)),
    p95: Math.round(q(0.95)),
    p99: Math.round(q(0.99)),
    over50: samples.filter(s => s > 50).length,
    over100: samples.filter(s => s > 100).length
  }
}

async function main() {
  const { getEmbedding, getEmbeddings } = require('../rag-vector')

  console.log('=== 实验一：基线（无 embedding，纯定时器）===')
  const base = startLagProbe()
  await new Promise(r => setTimeout(r, 1500))
  console.log(JSON.stringify(summarize('基线', await base.stop(100)), null, 1))

  console.log('\n=== 实验二：模型预热 ===')
  const t0 = performance.now()
  await getEmbedding('预热文本')
  console.log(`首次 embedding（含模型加载）耗时 ${Math.round(performance.now() - t0)}ms`)

  console.log('\n=== 实验三：单条推理（检索场景）===')
  const p3 = startLagProbe()
  const t1 = performance.now()
  await getEmbedding('这是一段用来测试事件循环阻塞的中文文本，长度接近真实的知识库片段，大约六十字。')
  const singleMs = performance.now() - t1
  const s3 = await p3.stop(200)
  console.log(`单次推理耗时 ${Math.round(singleMs)}ms`)
  console.log(JSON.stringify(summarize('单条推理期间', s3), null, 1))

  console.log('\n=== 实验四：批量推理 50 段（文档入库场景）===')
  const chunks = Array.from({ length: 50 }, (_, i) =>
    `第 ${i + 1} 段知识库文本，内容是关于系统设计与实现细节的说明性文字，长度接近真实切片。`)
  const p4 = startLagProbe()
  const t2 = performance.now()
  await getEmbeddings(chunks)
  const batchMs = performance.now() - t2
  const s4 = await p4.stop(200)
  console.log(`50 段批量推理耗时 ${Math.round(batchMs)}ms`)
  console.log(JSON.stringify(summarize('批量推理期间', s4), null, 1))

  console.log('\n=== 实验五：批量推理 200 段（大文档入库）===')
  const big = Array.from({ length: 200 }, (_, i) =>
    `第 ${i + 1} 段知识库文本，内容是关于系统设计与实现细节的说明性文字，长度接近真实切片。`)
  const p5 = startLagProbe()
  const t3 = performance.now()
  await getEmbeddings(big)
  const bigMs = performance.now() - t3
  const s5 = await p5.stop(200)
  console.log(`200 段批量推理耗时 ${Math.round(bigMs)}ms`)
  console.log(JSON.stringify(summarize('大批量推理期间', s5), null, 1))

  console.log('\n=== 结论 ===')
  const rows = [s3, s4, s5].filter(r => r && r.count)
  const worst = rows.reduce((a, c) => (c.max > (a?.max ?? -1) ? c : a), null)
  console.log(`单条推理 ${Math.round(singleMs)}ms / 50段 ${Math.round(batchMs)}ms / 200段 ${Math.round(bigMs)}ms`)
  if (!worst) {
    console.log('⚠️ 未采到有效样本，无法判定。')
  } else {
    console.log(`最大 event loop lag：${worst.max}ms（${worst.label}）`)
    if (worst.max > 50) {
      console.log('❌ 确认：embedding 推理阻塞主线程事件循环。')
      console.log(`   单条检索影响小（${Math.round(singleMs)}ms），但文档入库的批量推理` +
        `会拖住同期所有请求（最坏 ${worst.max}ms）。`)
      console.log('   → 需要把推理挪到 worker_threads。')
    } else {
      console.log('✅ 未见明显阻塞，当前规模可接受。')
    }
  }
}

main().catch(err => {
  console.error('探针失败：', err.message)
  process.exit(1)
})
