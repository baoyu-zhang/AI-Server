/**
 * ecosystem.config.cjs —— pm2 进程守护配置
 *
 * ===== 为什么需要 pm2 =====
 * `nohup node index.js &` 三个问题：终端关了日志没地方看、进程崩了没人拉起、
 * 改代码要手动 kill + 重启。pm2 一次解决：崩溃自动重启、日志集中管理、
 * `pm2 reload` 零停机重启（对我们这个单进程服务就是快速重启）。
 *
 * ===== 双形态（Phase 5 条件化）=====
 * DEPLOY_MODE=sqlite（默认，也是当前唯一交付形态）：
 *   fork × 1。SQLite 单文件 + 进程内串行队列（index-serializer）+ 内存限流
 *   + 会话归属 Map，全是进程本地状态。开 cluster 会让每个进程各持一份，
 *   同毫秒写同一文件抢锁——这正是项目从一开始就没开 cluster 的原因。
 * DEPLOY_MODE=pg（Phase 1 可选分支，仅自用服务器演练）：
 *   cluster + instances=max + sticky。只有换成 PostgreSQL / Redis 之后，
 *   多进程才不会因文件锁互相打架；sticky 保证同一 WebSocket/SSE 会话留在同一进程。
 *   ★ 切 pg 前必须先完成 Phase 1：db-pg.js / tenant-resolve 的 search_path /
 *   rate-limit 的 Redis 滑窗。只改这一行会直接把服务搞挂。
 *
 * kill_timeout 比应用的 SHUTDOWN_TIMEOUT_MS 多留 5 秒：应用先自己收尾（健康检查
 * 转 503 → 停 accept → 等活跃 SSE 走完 → 关库），实在卡死才由 pm2 强杀。
 * 日志轮转由 pm2-logrotate 负责（在 scripts/deploy-prod.sh 里配置 30 天），
 * pm2 的 ecosystem 本身没有 log_rotate 字段，写在这里不会生效。
 *
 * 常用命令（在 server/ 目录下）：
 *   pm2 start ecosystem.config.cjs      首次启动
 *   pm2 reload ai-server                改代码后零停机重启
 *   pm2 logs ai-server                  看实时日志（也可用 npm run logs 看落盘日志）
 *   pm2 status                          看存活状态
 *   pm2 startup && pm2 save             开机自启（服务器上执行一次）
 */
const DEPLOY_MODE = process.env.DEPLOY_MODE === 'pg' ? 'pg' : 'sqlite'
const isPg = DEPLOY_MODE === 'pg'
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS || 20000)

module.exports = {
  apps: [
    {
      name: 'ai-server',
      script: 'index.js',
      cwd: __dirname,
      // .env 里的变量由 dotenv 在应用内加载，这里只放"进程级"配置，避免两处维护
      exec_mode: isPg ? 'cluster' : 'fork',
      // 'max' 只给 pg 用；SQLite 必须是 1
      instances: isPg ? 'max' : 1,
      // sticky（pm2 ≥ 4）：cluster 模式下把同一 client 固定到同一 worker，
      // SSE 长连接和进程内会话状态才不会在 worker 之间跳。
      ...(isPg ? { sticky: true } : {}),
      autorestart: true,
      max_restarts: 20, // 短时间反复崩溃就别无限拉起了，多半是配置错误
      min_uptime: '30s', // 起来 30 秒才算"稳定"，防止启动即崩被算作正常运行
      restart_delay: 3000, // 崩溃后等 3 秒再拉：给磁盘 IO / 模型加载留口气
      max_memory_restart: '1G', // 内存超过 1G 自动重启：embedding 模型偶发泄漏的兜底
      kill_timeout: Math.max(5000, SHUTDOWN_TIMEOUT_MS + 5000),
      // env 只声明形态，不塞密钥；具体 .env 由应用自己的 dotenv 读
      env: {
        NODE_ENV: 'production',
        DEPLOY_MODE
      },
      out_file: './logs/pm2-out.log',
      error_file: './logs/pm2-err.log',
      merge_logs: true,
      time: true // 日志带时间戳
    }
  ]
}
