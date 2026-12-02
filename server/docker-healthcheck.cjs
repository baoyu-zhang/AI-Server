/**
 * docker-healthcheck.cjs —— 容器健康检查（替代原来只查 HTTP 200 的一行 fetch）
 *
 * 检查三层，按 DEPLOY_MODE 条件化：
 *   ① HTTP 200 + body.ready === true
 *      —— 200 只能证明进程活着；SIGTERM 收尾期间 /api/health 会返回 503，
 *         必须看 ready 才能让编排平台正确等待/切流量。
 *   ② embedding worker 状态可读
 *      —— workerAlive=false 可能是「空闲自回收」的正常状态，不能当失败；
 *         permanentlyDisabled=true 才是真降级（主线程同步推理，功能在但性能退化）。
 *         这里打 stderr 警告、不判失败：健康检查的目标是「服务可用」，不是「性能最优」。
 *   ③ DEPLOY_MODE=pg 时额外要求 pg pool ready
 *      —— pg 是 Phase 1 才引入的形态。未做完 Phase 1 就切 pg 会在这里直接失败，
 *         这正是我们要的：不让人以为「改一行 DEPLOY_MODE 就能开 cluster」。
 *         SQLite 形态没有 pg 字段，跳过这一层，第一天不会挂。
 *
 * 用法：放在 server/ 下（镜像里被 COPY 到 /app/），Dockerfile 里
 *   HEALTHCHECK CMD node docker-healthcheck.cjs
 */
const PORT = process.env.PORT || 3000
const MODE = process.env.DEPLOY_MODE === 'pg' ? 'pg' : 'sqlite'
const URL = `http://127.0.0.1:${PORT}/api/health`

async function main() {
  let data
  try {
    const res = await fetch(URL, { signal: AbortSignal.timeout(4000) })
    if (!res.ok) {
      console.error(`healthcheck: HTTP ${res.status}`)
      process.exit(1)
    }
    data = await res.json()
  } catch (err) {
    console.error(`healthcheck: 请求失败 ${err?.message || err}`)
    process.exit(1)
  }

  if (data.ready !== true) {
    console.error('healthcheck: ready=false（尚未 listen 完或正在 SIGTERM 收尾）')
    process.exit(1)
  }

  const emb = data.embedding
  if (!emb || typeof emb.enabled !== 'boolean') {
    console.error('healthcheck: /api/health 未返回 embedding 状态（版本不匹配？）')
    process.exit(1)
  }
  if (emb.permanentlyDisabled) {
    // 只警告：worker 挂了会自动回落到主线程推理，功能不中断
    console.error(`healthcheck: embedding worker 已永久禁用，检索降级为主线程（${emb.lastError || '原因未知'}）`)
  }

  if (MODE === 'pg') {
    const pg = data.pg
    if (!pg || pg.ready !== true) {
      console.error('healthcheck: DEPLOY_MODE=pg 但 pg pool 未就绪（Phase 1 未完成？）')
      process.exit(1)
    }
  }

  process.exit(0)
}

main().catch(err => {
  console.error(`healthcheck: 未预期异常 ${err?.stack || err}`)
  process.exit(1)
})
