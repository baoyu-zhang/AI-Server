// 结构化日志必须第一个加载：它要接管 stdout/stderr 把输出落盘，
// 晚于 dotenv/其他模块加载的话，启动期那几行（injected env、模型加载）就漏了
const { log, httpLog } = require('./logger')
require('dotenv').config() // 加载 .env 中的环境变量（DEEPSEEK_API_KEY）
const express = require('express')
const { authRouter, requireAuth } = require('./auth')
const { ssoRouter } = require('./sso')
const { licenseGate } = require('./license')
const { resolveTenant } = require('./tenant-resolve')
const { assertProductionConfig, attachSecurity } = require('./security')
const { attachRequestContext, attachGraceful, markReady } = require('./runtime')
const { attachMetrics } = require('./ops-metrics')
const { registerPublicRoutes } = require('./routes/public')
const { registerProtectedRoutes } = require('./routes')
const { registerErrorHandlers } = require('./routes/error-handler')
const { bootstrapRbac } = require('./rbac')
const { aguiRateLimit, compatRateLimit } = require('./chat-rate-limit')
const bootstrap = require('./bootstrap')

/**
 * 入口只做两件事：按顺序装配中间件/路由，然后 listen。
 *
 * 2026-11-29 拆分前本文件 2695 行、直接 require 30 个模块，其中一大半只是为了
 * 给路由递依赖，另有 rag-vector / scenario-registry / model-provider 被重复 require。
 * 现在职责分布：
 *   routes/public.js        品牌 / 健康 / 签名图片 / 静态托管（鉴权前）
 *   routes/index.js         受保护路由统一装配
 *   routes/{agui,documents,compat,misc,credentials,admin,error-handler}.js
 *   agui-tools.js           工具定义与审批协议
 *   agui-protocol.js        AG-UI ↔ AI SDK 消息转换（纯函数）
 *   session-ownership.js    会话归属表
 *   rbac.js / model-access.js / chat-rate-limit.js / bootstrap.js
 *
 * ⚠️ 挂载顺序是鉴权的骨架，错一行就漏一个口子：
 *   ① 公开端点必须在 requireAuth 之前；
 *   ② /api/auth 必须先挂（登录接口本身不能要求已登录）；
 *   ③ requireAuth 紧随其后，成为其后所有端点的总闸门——
 *      以后新加路由只要写在这行之后，就自动受保护。
 *   ④ 404 兜底与错误出口必须在所有路由之后。
 */
const app = express()
const PORT = process.env.PORT || 3000

// P0 启动自检：生产模式下弱口令 / 缺密钥 / 数据目录不可写，直接让进程起不来
assertProductionConfig()
// 安全头与请求上下文要挂在最外层，这样静态资源、健康检查、错误响应都带得上
attachSecurity(app)
attachRequestContext(app)
app.use(resolveTenant) // 多租户：必须在 /api/auth 与 requireAuth 之前——登录和鉴权都要在正确的库里查用户
// 运行指标：挂在鉴权之前，401/404 这类"没进业务路由就结束"的请求也要计入
attachMetrics(app)
// AG-UI 对话消息会带完整 history，容易超过默认 100KB——放宽到 500KB 够用
app.use(express.json({ limit: '500kb' }))
app.use(httpLog) // 挂在请求上下文之后：每行访问日志自动带 requestId

// 公开端点：登录页要品牌、探针要健康、<img src> 发不出 Authorization 头
registerPublicRoutes(app)

// 许可闸门只拦「新登录 / 新注册」，且仅在 LICENSE_ENFORCE=1 时生效
app.use('/api/auth', licenseGate)
app.use('/api/auth', authRouter)
// SSO 免登录票据交换（/api/auth/sso）：同样在 licenseGate 闸门之后——
// 票据换 session 本质上是"新登录"，LICENSE_ENFORCE=1 时必须一并拦住
app.use('/api/auth', ssoRouter)

app.use(requireAuth)
registerProtectedRoutes(app, { aguiRateLimit, compatRateLimit })

registerErrorHandlers(app)

bootstrapRbac() // 按 ADMIN_USERNAME/PASSWORD 准备管理员账号，幂等
bootstrap.checkConfig() // 缺 API Key 直接退出；配置核对表只打印不改行为
bootstrap.initStores() // 向量索引初始化失败不阻断启动

const server = app.listen(PORT, () => {
  markReady() // listen 成功后健康检查才返回 200，关停时再置回 503
  bootstrap.logStartup(PORT)
  bootstrap.startBackgroundJobs()
})

// P1 优雅关闭：收到 SIGTERM 后先让健康检查转 503、停止接新连接，
// 等正在流式回答的 SSE 跑完（最多 20 秒）再关库退出，避免 pm2 restart 掐断用户回答。
attachGraceful(server)
