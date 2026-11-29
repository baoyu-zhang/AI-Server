/**
 * index-serializer.js —— Vectra LocalIndex 的串行队列（公共工厂）
 *
 * ===== 为什么必须有这把锁 =====
 * Vectra 0.15 的 LocalIndex 没有任何并发保护，实测踩过两个坑（详见 memory-vector.js 顶部注释）：
 *   ① 写盘用 fs.writeFile 而非「临时文件 + rename」，两个写操作重叠会把 index.json 写成坏 JSON；
 *   ② 用实例字段 this._update 表示"当前更新"，并发时一个写清空后另一个继续改 it → TypeError。
 * 这两个都不是理论风险：批量删除的 Promise.all 用例当场复现过 ①，且索引损坏后连重建工具都读不出来。
 *
 * ===== 为什么是「每个索引实例一把锁」而不是全局一把 =====
 * memory-vector 用 PATHS.MEMORY_INDEX_DIR，rag-vector 用 PATHS.VECTOR_INDEX_DIR，是两个独立实例。
 * 它们各自维护 this._update，互不干扰，所以各自串行即可；共用一把锁只会白白降低并发。
 * 但**同一个实例**上的所有操作（读也算）必须排队——写写到一半时读会读到半截 JSON。
 *
 * ===== 队列不能被前一个任务的失败卡死 =====
 * 串联用的链只关心"完成"，不关心"成功"；失败信息由调用方自己的 try/catch 处理。
 */
const { AsyncLocalStorage } = require('node:async_hooks')

function createIndexSerializer(label = 'index') {
  let chain = Promise.resolve()
  let rebuildCount = 0
  // 重入检测：锁内再调同锁会永久自锁（实测上传接口卡死 60 秒、无报错、服务还"活着"，
  // 是最难查的一类故障）。用 ALS 区分「同一异步链嵌套」与「不同请求并发」：
  // 每个进队的任务在自己的 ALS 作用域里运行，嵌套调用能看见标记，并发任务互相看不见。
  const inLock = new AsyncLocalStorage()

  /**
   * 把一次索引操作排进串行队列。不可重入——锁内需要再次访问索引时，
   * 直接调用底层 index 方法，不要再套一层 serialize。
   * @template T
   * @param {() => Promise<T>} fn 要执行的索引操作
   * @returns {Promise<T>}
   */
  function serialize(fn) {
    if (inLock.getStore()) {
      throw new Error(`[${label}] 检测到锁重入：锁内请直接操作索引实例，不要再次 serialize（否则会自锁）`)
    }
    // 链只关心"完成"不关心"成功"，前一个任务失败不能卡死队列。
    const run = () => inLock.run(true, fn)
    const result = chain.then(run, run)
    chain = result.then(() => undefined, () => undefined)
    return result
  }

  /** 记一次「索引损坏自动重建」。可观测：功能恢复了，但病因（队列被绕过）不该被藏起来。 */
  function noteRebuild(reason) {
    rebuildCount++
    console.warn(`[${label}] 索引不可用，自动重建（第 ${rebuildCount} 次）：${reason || ''}`)
  }

  function getRebuildCount() {
    return rebuildCount
  }

  return { serialize, noteRebuild, getRebuildCount }
}

module.exports = { createIndexSerializer }
