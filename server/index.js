// 结构化日志必须第一个加载：它要接管 stdout/stderr 把输出落盘，
// 晚于 dotenv/其他模块加载的话，启动期那几行（injected env、模型加载）就漏了
const { log, httpLog } = require('./logger')
require('dotenv').config() // 加载 .env 中的环境变量（DEEPSEEK_API_KEY）
const express = require('express') // 引入 Express 框架
const { tool, jsonSchema } = require('ai') // 引入 AI SDK 的工具定义与 JSON Schema 适配（流式主链路已抽到 chat-core.js）
const { z } = require('zod') // 引入 zod，用于声明工具入参结构
const multer = require('multer')
const { randomUUID } = require('node:crypto') // 生成 AG-UI 的 threadId / runId / messageId
const { EventEncoder } = require('@ag-ui/encoder') // AG-UI 官方 SSE 事件编码器
const fs = require('fs') // 用于清理解析后的临时文件
const path = require('path') // 用于解析上传文件的后缀名
const { UPLOAD_DIR, ALLOWED_EXTS, LEGACY_EXTS, IMAGE_EXTS, extractFileText, splitTextIntoChunks } = require('./rag-utils')
const { initVectorStore, batchInsertEmbedding, searchVector, getDocuments, getDocumentContext, getCandidates, getJobs, deleteDocument } = require('./rag-vector')
const { addSessionFile, addSessionImage, hydrateSessionImages, deleteSessionFile, getSessionFiles, getSessionImages, searchSessionFiles, getSessionFileContext } = require('./session-files')
const { saveImage, readImage, deleteImage, pruneImages, urlFor, verify: verifyImageSig } = require('./image-store') // 会话图片落盘 + 签名 URL
const { prepareChatStream, MAX_CONTEXT_TOKENS } = require('./chat-core') // 聊天主链路（裁剪/附件/选模型/streamText）
const { buildPlan, advancePlan, settlePlan } = require('./plan-core') // 多步骤计划状态机（纯函数，离线 golden set 共用同一份）
const { listModels, isKnownModel, DEFAULT_MODEL } = require('./models') // 可选模型注册表（前端下拉的数据源）
const { scanInjection, injectionWarning } = require('./prompt-guard') // 检索片段的注入扫描与就地警告
const { scoreResumeAgainstJD } = require('./score-resume') // 招聘场景的领域能力：简历 × JD 匹配度评估
const { weatherReport } = require('./weather') // 天气查询：短超时 + 换连接重试 + 去重缓存（单测 test-weather.cjs）
const { authRouter, requireAuth, hashPassword } = require('./auth') // 注册/登录 + 全局鉴权闸门
const { recordAudit, listAudit } = require('./audit') // 操作审计：谁批准了什么写操作
const { startAutoBackup } = require('./backup') // SQLite 定时备份（VACUUM INTO）
const { saveRun, listThreads, getThreadMessages } = require('./threads-store') // 会话落库
const { saveUsage, listUsage, sumUsage } = require('./usage-store') // 模型用量落库
const { checkQuota, checkTenantQuota, quotaSummary, setUserQuota } = require('./quota') // 每日 Token 配额（P0：成本闸门；租户级为套餐层）
const { createRateLimit } = require('./rate-limit') // 通用频控（P0：防合法凭证的高频滥用）
const { forgetMemory, listMemories, getMemory, deleteMemory } = require('./memory-store') // 跨会话长期记忆（写入链路已移到 memory-write.js）
const { initMemoryVectorStore } = require('./memory-vector') // 记忆向量索引（读写与对账都封装在模块内）
const { buildMemoryContext } = require('./memory-context') // 记忆注入策略（核心全量 + 一般检索）
const { writeFactWithJudgement } = require('./memory-write') // 记忆写入统一链路（工具与自动抽取共用）
const { scheduleAutoExtract } = require('./memory-auto') // 一轮对话结束后的异步事实抽取（fire-and-forget）
const { createApiKey, listApiKeys, revokeApiKey } = require('./api-keys') // API Key 签发/校验
const db = require('./db') // SQLite 数据层（RBAC 引导直接写 users.role）
const { EVENTS: WEBHOOK_EVENTS, addWebhook, listWebhooks, deleteWebhook, dispatchWebhook } = require('./webhook-store') // Webhook 事件通知
const { initMcp, getMcpTools, listMcpServers, isMcpApprovalTool, getMcpToolInfo, callMcpTool } = require('./mcp-client') // MCP 客户端：外部 server 的工具热插拔
const { assertProductionConfig, attachSecurity } = require('./security') // P0：生产配置自检 + 安全响应头 + CORS
const { attachRequestContext, attachGraceful, markReady, isReady, isShuttingDown, getActiveRequests, getRequestId } = require('./runtime') // P1：请求 ID / 就绪状态 / 优雅关闭
const { attachOpsAlert } = require('./ops-alert') // P1：错误阈值运维告警（挂在统一错误出口之前）
const { accountRouter } = require('./account-routes') // P2：账号自助 / 记忆 / 会话删除 / 用户停用
const { deleteDocumentByFileId } = require('./rag-vector') // P2：按文档唯一 id 清理向量片段
const { getBranding } = require('./branding') // 第二阶段：运行时品牌配置（公开端点，登录页要用）
const { licenseGate } = require('./license') // 第二阶段：许可状态与可选的到期停用闸门
const { resolveTenant, describeTenantMode } = require('./tenant-resolve') // 多租户阶段 2a：把请求绑定到租户库（无租户头→默认库）
const { router: tenantAdminRouter, requireDefaultTenant } = require('./tenant-admin-routes') // 多租户管理接口（仅默认库 admin）
const tenantMod = require('./tenant') // 租户注册表（模型白名单等套餐配置的读取方）
const tenant = tenantMod // 统一命名：下面各处用 tenant.xxx

/**
 * 当前请求租户的模型白名单。默认租户 / 未配置 → 空数组（全部开放）。
 * 抽成函数而不是每处内联 tenant.getTenantAllowedModels(tenant.getTenantId())：
 * 三处调用（/api/models、/agui、/v1）语义相同，改口径只动这一处。
 */
function tenantAllowedModels() {
  try {
    return tenant.getTenantAllowedModels(tenant.getTenantId())
  } catch {
    return [] // 注册表异常时宁可不限制（回落平台默认行为），也不能把所有人挡死
  }
}

// ===== RBAC 引导：启动时按环境变量准备管理员账号 =====
// 为什么启动时做而不是注册时：注册时判断"是不是第一个用户"很脆弱（重装库、
// 测试造数据都会改变结果）；环境变量是显式声明，改管理员 = 改 env 重启，可预期。
// 库里 role 只存结果：env 没设时没有任何人是 admin，管理接口对所有人都 403（安全默认值）。
//
// 两种用法：
//   ① 只设 ADMIN_USERNAME   —— 把"已注册"的用户提升为 admin（不动密码）
//   ② ADMIN_USERNAME + ADMIN_PASSWORD —— 保证这个账号存在、密码与 env 一致、
//      且是 admin。适合第一次部署：不用先走注册流程再手动提升。
//      注意：账号已存在时密码也会被重置为 env 值——env 是唯一事实源，
//      否则会出现"env 写了新密码但库里还是旧的"这种难以排查的漂移。
{
  const adminName = process.env.ADMIN_USERNAME
  const adminPassword = process.env.ADMIN_PASSWORD

  if (adminName && adminPassword) {
    // 用法②：先查再插/改，幂等——重启多少次结果都一样
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(adminName)
    if (!existing) {
      const id = crypto.randomUUID()
      db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, adminName, hashPassword(adminPassword), 'admin', Date.now())
      console.log('[rbac] 已创建管理员账号:', adminName)
    } else {
      // 密码重置为 env 值 + 确保是 admin：即使之前被降权/改密，重启即回归声明状态
      db.prepare("UPDATE users SET password_hash = ?, role = 'admin' WHERE username = ?")
        .run(hashPassword(adminPassword), adminName)
      if (existing) console.log('[rbac] 管理员已存在，密码已与 ADMIN_PASSWORD 对齐:', adminName)
    }
  } else if (adminName) {
    // 用法①：只提权不改密码（密码归用户自己管理）
    const updated = db.prepare("UPDATE users SET role = 'admin' WHERE username = ? AND role != 'admin'").run(adminName)
    if (updated.changes) console.log('[rbac] 已提升管理员:', adminName)
  } else if (adminPassword) {
    // 配了密码却没配用户名：多半是手误，明确报出来而不是静默忽略
    console.warn('[rbac] ⚠️ 检测到 ADMIN_PASSWORD 但没有 ADMIN_USERNAME，已忽略——请同时设置两个变量')
  }
}

/**
 * requireAdmin —— 管理接口的角色闸门（必须挂在 requireAuth 之后：先有身份，再谈权限）。
 * 为什么写中间件而不是每个接口里 if：判断逻辑一处收敛，漏判的风险只有"忘挂中间件"一种，
 * 而且忘挂了接口还在 requireAuth 之后，最多是自己看自己——不会变成无鉴权的公开接口。
 */
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: '需要管理员权限' })
  }
  next()
}
const {
  CANDIDATE_STATUS, // 状态白名单，工具入参的 enum 与写库校验共用一份
  listCandidates: listCandidateRecords,
  upsertCandidate,
  updateCandidateStatus,
  recordScore
} = require('./candidates-store')
const app = express() // 创建 Express 应用实例
const PORT = process.env.PORT || 3000 // 服务端口：Railway 会注入 PORT，本地默认 3000
// P0 启动自检：生产模式下弱口令 / 缺密钥 / 数据目录不可写，直接让进程起不来
assertProductionConfig()
// 顺序要求：安全头与请求上下文要挂在最外层，这样静态资源、健康检查、错误响应都带得上
attachSecurity(app)
attachRequestContext(app)
app.use(resolveTenant) // 多租户：必须在 /api/auth 与 requireAuth 之前——登录和鉴权都要在正确的库里查用户
app.use(express.json()) // 注册 JSON 请求体解析中间件
app.use(httpLog) // 访问日志挂在请求上下文之后：每行访问日志自动带 requestId

// ===== 聊天链路频控（P0）=====
// 维度用 userId：session 和 API key 两种凭证在这里已经统一成 req.user，一视同仁。
// /agui 是网页聊天、/v1 是程序调用——程序更容易写出死循环，所以上限给得更紧。
// 环境变量可调：CHAT_RATE_MAX / COMPAT_RATE_MAX / RATE_WINDOW_MS，0 表示不限制（仅调试用）。
const RATE_WINDOW_MS = Math.max(1000, Number(process.env.RATE_WINDOW_MS || 60 * 1000))
const CHAT_RATE_MAX = Number(process.env.CHAT_RATE_MAX ?? 30)
const COMPAT_RATE_MAX = Number(process.env.COMPAT_RATE_MAX ?? 20)
const aguiRateLimit = CHAT_RATE_MAX > 0
  ? createRateLimit({ windowMs: RATE_WINDOW_MS, max: CHAT_RATE_MAX, key: req => req.user?.userId, name: 'agui' })
  : (req, res, next) => next()
const compatRateLimit = COMPAT_RATE_MAX > 0
  ? createRateLimit({ windowMs: RATE_WINDOW_MS, max: COMPAT_RATE_MAX, key: req => req.user?.userId, name: 'compat' })
  : (req, res, next) => next()

// 挂载顺序是鉴权的骨架，错一行就漏一个口子：
//   ① /api/auth 必须先挂（登录接口本身不能要求已登录）；
//   ② requireAuth 紧随其后，成为其后所有端点的总闸门——
//      以后新加路由只要写在这行之后，就自动受保护，"忘了加鉴权"这类事故在结构上不可能发生。
// ===== 品牌配置（公开端点，必须在 requireAuth 之前）=====
// 登录页是用户「还没登录」时看到的第一屏：客户名、产品名、Logo、协议链接都在
// 这个接口里。若要求 token，就会变成「没登录 → 拿不到品牌 → 登录页显示成默认品牌」
// 的鸡生蛋问题。安全性靠字段白名单（branding.js 的 normalize），不靠鉴权。
// no-store 是刻意的：客户改了卷里的 branding.json 后刷新浏览器应立即看到新品牌，
// 不能被 CDN / 浏览器缓存成旧的那份；这个响应体只有几百字节，没有缓存收益。
app.get('/api/branding', (req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.json(getBranding())
})

// ===== 许可闸门：只拦「新登录 / 新注册」，且仅在 LICENSE_ENFORCE=1 时生效 =====
// 挂在 authRouter 之前，登录逻辑本身保持干净；默认未配置许可时直接 next()，
// 对现有本机 / Railway / 离线包部署零影响。详见 license.js 顶部的设计取舍。
app.use('/api/auth', licenseGate)
app.use('/api/auth', authRouter)
// 健康检查必须在 requireAuth 之前：容器编排（HEALTHCHECK/探针）不带 token，
// 它只关心"进程活着没"，不关心你是谁
app.get('/api/health', (req, res) => {
  // ready=false 的两种情况：还没 listen 完、或收到 SIGTERM 正在收尾。
  // 返回 503 让 Railway 继续等待/切流量，不要在这个窗口把新请求打进来。
  const ok = isReady()
  res.status(ok ? 200 : 503).json({
    ok,
    ready: ok,
    uptime: Math.round(process.uptime()),
    activeRequests: getActiveRequests(),
    shuttingDown: isShuttingDown(),
    // embedding worker 状态：worker 挂了会自动降级到主线程同步推理，功能不中断，
    // 但性能会退化——这个字段让运维一眼看出当前跑在哪条路径上。
    embedding: require('./embedding-pool').getStatus(),
    // 离线体检：vector = 命中本地模型走向量+BM25 混合；bm25 = 未找到模型、已禁用下载，
    // 只用 BM25 关键词检索。运维用 mode 一眼判断客户现场是不是"缺模型降级"状态。
    retrievalMode: require('./rag-vector').getEmbeddingMode(),
    // 多租户入口配置：生产上线后 curl /api/health 一眼确认 Host 模式和域名白名单是否真的生效
    tenantMode: describeTenantMode(),
    // 模型接入点：内网私有化部署时连的是客户自己的大模型网关（DEEPSEEK_BASE_URL），
    // 现场排障第一件事就是看这个字段——endpoint=custom 说明已切到内网网关，
    // official 说明还在连官方地址（客户机如果不出网，这里就会暴露问题）。
    modelEndpoint: require('./model-provider').describeProvider(),
    // 当前环境实际会交给模型的工具清单。
    // 直接复用 createTools，而不是另写一份名字数组——两者逻辑一旦漂移，
    // 就会出现「health 说天气开着、实际根本没挂」这种误导性诊断结果。
    // 内网场景最常见的用途：确认 WEATHER_ENABLED=0 生效了（列表里没有 getWeather）。
    tools: Object.keys(createTools('health-probe', 'health-probe', {}))
  })
})
// ===== 会话图片读取（签名 URL，不走 Authorization 头）=====
// 为什么单独放在鉴权闸门之前：<img src> 发不出 Authorization 头。
// 安全性由 sig 保证（HMAC(fileId)，密钥存 data/.image-secret，重启不变），
// 所以这里不需要 req.user——签名对得上就说明链接是服务端自己签发的。
app.get('/api/chat-images/:fileId', (req, res) => {
  const { fileId } = req.params
  // P0：设了 IMAGE_SIGN_TTL_DAYS 时新链接会带 exp；不带 exp 的是历史/本地链接，按原逻辑校验
  const exp = req.query.exp ? String(req.query.exp) : undefined
  if (!verifyImageSig(fileId, String(req.query.sig || ''), exp)) {
    return res.status(403).json({ error: '图片链接无效或已过期' })
  }
  const raw = readImage(fileId)
  if (!raw) return res.status(404).json({ error: '图片不存在或已清理' })
  res.setHeader('Content-Type', raw.mime)
  // 签名地址内容永不变（fileId 唯一），可以放心让浏览器缓存，刷新不再重复下载。
  // 带有效期的链接缓存时间要小于有效期，否则浏览器会拿着缓存绕过服务端过期检查。
  res.setHeader('Cache-Control', `private, max-age=${exp ? 3600 : 86400}`)
  res.send(raw.buffer)
})
// ===== 前端静态托管（P0 部署）=====
// 生产部署不再单独跑 vite dev server（8082）：web/ 构建出的 dist/ 由本服务直接托管，
// 一个端口对外。存在才挂——本地开发没有 dist 时，行为和原来完全一样。
//
// 挂载位置必须在 requireAuth 之前：登录页、静态资源（js/css）是给"还没登录的人"用的，
// 套鉴权等于鸡生蛋问题（没登录 → 拿不到页面 → 永远没法登录）。API 照旧受保护：
// SPA fallback 对 /api 路径 next() 放行，落到下面的 requireAuth 总闸门。
const WEB_DIST = process.env.WEB_DIST || path.join(__dirname, '..', 'web', 'dist')
if (fs.existsSync(WEB_DIST)) {
  app.use(express.static(WEB_DIST, { index: 'index.html' }))
  // SPA fallback：非 /api 的 GET 请求（如浏览器直接刷新 /chat 页）统一回 index.html，
  // 让前端路由接管。API 404 仍然走 JSON 兜底，不会被这里吞掉。
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next()
    res.sendFile(path.join(WEB_DIST, 'index.html'))
  })
  console.log('[static] 已托管前端构建产物:', WEB_DIST)
} else {
  // 云上走到这里 = 镜像里没有前端产物。最常见的根因是 Railway 的 Root Directory 填成了
  // server，于是平台用了只带后端的 server/Dockerfile。以前请求会继续落到 requireAuth，
  // 返回 {"error":"未登录，请先登录"}，看起来像鉴权坏了，其实是压根没有页面可登录。
  // 所以这里给一个能自解释的诊断页，把修复方法直接写在浏览器里，不再让人猜。
  console.warn('[static] 未找到 web/dist：镜像缺少前端产物。云端部署请确认 Root Directory=/ 且使用仓库根 Dockerfile')
  app.use((req, res, next) => {
    // 只拦页面类 GET；API 请求照旧放行到后面的鉴权与路由
    if (req.method !== 'GET' || req.path.startsWith('/api')) return next()
    res.status(503).type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>前端产物缺失</title></head>
<body style="font:14px/1.8 system-ui,-apple-system,sans-serif;max-width:720px;margin:60px auto;padding:0 24px">
<h1>服务已启动，但镜像里没有前端页面</h1>
<p>后端是活的，只是找不到 <code>web/dist</code>，所以没有登录页。云端部署请依次检查：</p>
<ol>
<li>Railway → Settings → Source → <b>Root Directory 必须是 <code>/</code></b>（不是 <code>server</code>，也不是仓库名）；</li>
<li>Build Logs 里应当出现 <code>vue-tsc -b &amp;&amp; vite build</code>，说明用的是仓库根 Dockerfile 的两阶段构建；</li>
<li>改完重新部署，本页会变成正常的登录页。</li>
</ol>
<p style="color:#666">本机开发不受影响，可继续用 vite dev server（8082）。</p>
</body></html>`)
  })
}

app.use(requireAuth)

// P2：账号自助 / 记忆管理 / 会话删除 / 用户停用，自动受上面这层鉴权保护。
// Router 只匹配自己那 6 条路径，未命中会 next() 落到后面的既有路由，不冲突。
app.use('/api', accountRouter)

// ========== 会话附件归属 ==========
// sessionId 由前端生成，属于不可信输入：不绑定归属的话，B 用户拿 A 的 sessionId
// 就能把附件传进 A 的会话、读到 A 的附件清单。claim 一次后绑定不变。
const sessionOwners = new Map() // sessionId -> userId

/** 声明会话归属。返回 false 表示该会话属于别人，调用方必须拒绝请求 */
function claimSession(sessionId, userId) {
  const owner = sessionOwners.get(sessionId)
  if (owner === undefined) {
    sessionOwners.set(sessionId, userId)
    return true
  }
  return owner === userId
}
// 启动服务初始化向量库
initVectorStore().catch(err => console.error('向量库初始化失败', err))
// 记忆向量索引独立于知识库索引（避免 BM25 的 df/idf 被记忆污染），
// 失败不阻断启动：检索会降级成"按重要性选取"，功能仍然可用。
initMemoryVectorStore().catch(err => console.error('记忆向量索引初始化失败（记忆检索将降级）', err))

const DEEPSEEK_API_KEY = process.env.DEEPSEEK_API_KEY // 读取 DeepSeek API Key
if (!DEEPSEEK_API_KEY) { // 校验 API Key 是否缺失
  console.error('❌ .env 缺少 DEEPSEEK_API_KEY') // 缺失时输出错误提示
  process.exit(1) // 终止进程，避免带着错误配置继续运行
}

// 模型客户端、token 统计、上下文裁剪、附件注入、streamText 调用都已移到 chat-core.js

// 判断用户问题是否在问本次附件；短问题（如“这是什么”）也按附件意图处理
function isAttachmentQuery(query, files) {
  const q = String(query || '').trim()
  if (!q) return false
  if (files.some(file => q.includes(file.fileName) || file.fileName.includes(q))) return true
  if (/附件|文件|文档|发票|这个|这份|这张|上述|它|总结|概括/.test(q)) return true
  return q.length <= 6
}

// 按名次融合多个检索源的结果（RRF）
// 为什么不能直接按 score 排序：知识库走的是"向量 + BM25 融合分"，会话附件走的是纯 cosine，
// 两者的分数量纲不同，直接比较会让一方系统性地碾压另一方（比如附件 cosine 0.6 永远压过融合分 0.4）。
// 排名是唯一可比的信号，所以按 1/(60 + rank) 累加，与 rag-vector.js 内部的融合口径保持一致。
const MERGE_RRF_K = 60
function mergeByRank(lists, topK) {
  const merged = new Map()
  for (const list of lists) {
    list.forEach((item, index) => {
      // 同一片段在不同源里不会重名，用来源 + 文件名 + 正文前缀做 key 即可
      const key = `${item.sourceType}|${item.fileName}|${item.content.slice(0, 40)}`
      const rankScore = 1 / (MERGE_RRF_K + index + 1)
      const current = merged.get(key)
      if (current) {
        current.raw += rankScore // 两源都命中，说明更可信
      } else {
        merged.set(key, { ...item, raw: rankScore })
      }
    })
  }
  // 统一归一化到 0~1：双源都排第 1 得 1.0，单源排第 1 得 0.5
  // 必须是"先累加原始分、最后一次性归一化"；初始值归一化后再累加原始分，两种量纲会混在一起
  const maxRaw = 2 / (MERGE_RRF_K + 1)
  return [...merged.values()]
    .map(({ raw, ...item }) => ({ ...item, score: Number((raw / maxRaw).toFixed(4)) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, topK)
}

// ========== 多步骤计划（plan）：数据结构与推进规则 ==========
// buildPlan / advancePlan / settlePlan 已抽到 ./plan-core（本文件顶部 require）。
// 为什么整数组 replace 而不做逐项 JSON Patch：
//   ① 计划最多 6 步，全量下发的载荷约 200 字节，比 path 拼接方案更省心；
//   ② server 端 applyStateOps 只实现了 add /sources/- 和 replace /<key> 两种 op，
//      逐项更新会写出 /plan/steps/0/status 这种三段路径，它会把 key 认成 "plan/steps/0/status"；
//   ③ 前端 agui/agentState.ts 的 replace 分支已经支持，不用动。
// 结论：replace /plan 是当前架构下改动面最小的做法。

// ========== 工具集合：按会话构建 ==========
// 工具分三类，差别不在"功能"，而在"谁执行、什么时候执行"：
//   ① 服务端工具（本函数）：有 execute，流内立即执行，结果自动回填给模型继续生成
//   ② 前端工具（createFrontendTools）：无 execute，本轮结束，浏览器执行后下一轮 run 带回结果
//   ③ 审批工具（createApprovalTools）：无 execute，收尾转成 interrupt，用户 resume 后才执行
//
// 为什么用工厂函数而不是模块级常量对象：
// 附件检索需要 sessionId。若做成常量，这个 id 只能靠全局变量传递，
// 多请求并发时会串号（A 用户检索到 B 用户的附件）。工厂函数把状态收进闭包，天然隔离。
// userId 同理：检索、候选人清单、评分都必须圈定在"当前登录用户"的可见范围内。
//
// hooks 是为"工具执行要影响 UI 状态"准备的出口。为什么不在这里直接 send STATE_DELTA：
// 这个函数同时被 /v1（纯 OpenAI 兼容，没有 AG-UI 事件流）和 /agui 使用，
// 把 SSE 编码逻辑塞进工具层会让 /v1 也依赖一套它不需要的东西。
// 端点通过 hooks 注入自己的实现，/v1 不传就是空对象，行为不变。
function createTools(sessionId, userId, hooks = {}) {
  // 容量维护已抽到 memory-write.js（工具与自动抽取共用同一份逻辑）。
  // 这里直接 import 的函数通过闭包捕获 userId 不现实，但因为函数签名本身就是 (uid, protectIds)，
  // 工具内部调用时显式传 userId 即可。

  const tools = {
    // ---- ① 服务端工具：模型调完立刻拿到结果 ----
    getCurrentTime: tool({
      // description 是模型判断"要不要调用"的唯一依据，不是给人看的注释。
      // 写清"用户问现在几点、当前日期时使用"，模型才知道何时触发；
      // 只写"获取当前时间"这种同义反复，会让它在无关问题上也乱调。
      description: '获取服务器当前时间，当用户问现在几点、当前日期时使用',
      inputSchema: z.object({}), // 无参数也要显式声明空对象，等于告诉模型"不要编参数"
      // 返回值直接进模型上下文，所以返回可读文本而不是时间戳
      execute: async () => new Date().toLocaleString('zh-CN')
    }),

    calculator: tool({
      description: '数学计算器，用于计算加减乘除，用户有数学计算时调用',
      // 用 zod 声明入参：AI SDK 会转成 JSON Schema 交给模型。
      // 类型和 enum 约束在这里做，模型就不容易给出 op:'加' 这种非法入参；
      // .describe() 也会一起下发，同样是给模型看的参数说明。
      inputSchema: z.object({
        a: z.number().describe('第一个数字'),
        b: z.number().describe('第二个数字'),
        op: z.enum(['+', '-', '*', '/']).describe('运算符')
      }),
      // 注意这里"返回错误文本"而不是抛异常：
      // execute 抛错会让这一轮对话直接失败；返回错误文本，模型能读到并自己换参数重试。
      execute: async ({ a, b, op }) => {
        let res
        switch (op) {
          case '+': res = a + b; break
          case '-': res = a - b; break
          case '*': res = a * b; break
          case '/':
            if (b === 0) return '错误：除数不能为0'
            res = a / b; break
          default:
            return '错误：运算符仅支持 + - * /'
        }
        return `计算结果：${a} ${op} ${b} = ${res}`
      }
    }),

    // ---- 生成式 UI：让模型"点菜"一个图表 ----
    // 这个工具不产生任何数据、不落库、不查库，它的唯一作用是把模型的意图变成结构化 UI spec。
    // 三个关键设计：
    //   ① spec 就是工具参数（args），不是返回值。
    //      前端读 step.input 渲染组件，所以大 JSON 不必塞回模型上下文（tool-result 会进下一轮），
    //      省 token 也避免模型把同一份数据用表格再复述一遍。
    //   ② 返回值只写"已经画好了 + 别重复"，这是给模型看的一句提示，不是给用户看的。
    //   ③ 为什么走工具而不是让模型直接吐 JSON 到正文：工具参数天然是 JSON、有 inputSchema 约束，
    //      而正文里塞 JSON 会把 markdown 渲染搞乱，还得再写一层解析。
    // 注意：这里只做轻校验，真正的 props 校验在前端 web/src/ui/spec.ts ——
    // 前端必须假设工具参数不可信（模型完全可能给出 "1,234"、"3万"、null 这类值）。
    renderChart: tool({
      description: `把数据画成图表展示给用户。以下情况调用：
            1. 用户明确要求"画个图/做个图表/可视化一下"；
            2. 你的回答里出现可比较的多组数值（如多月营收、各渠道人数、各环节耗时），
               用表格列出来很啰嗦、看图更直观时。
            不要调用：只有单个数值（一句话说清即可）、数据不来自用户提供的内容或检索结果（禁止编数据）。
            调用后不要再用表格或列表重复同样的数字，用一两句话说明结论即可。`,
      inputSchema: z.object({
        title: z.string().min(1).max(30).describe('图表标题，如"近 6 个月营收"'),
        // 用宽松的 string 而不是写死 enum：写死的话模型给个 "line" 会直接让工具调用报错、
        // 整轮回答中断；宽松处理最多是"画成柱状图"，前端只认 bar。
        type: z.string().optional().describe('图表类型，目前仅支持 bar（柱状图），省略即 bar'),
        unit: z.string().max(8).optional().describe('数值单位，如"万元""人"；没有就省略'),
        data: z
          .array(
            z.object({
              label: z.string().min(1).max(20).describe('这一项的名称，如"1月""研发部"'),
              value: z.number().describe('这一项的数值，必须是数字，不要带单位')
            })
          )
          .min(1)
          .max(24)
          .describe('数据项，1~24 条；超出会被截断')
      }),
      async execute({ title, data }) {
        // 只打日志，方便排查"用户说没看到图"到底是模型没调、还是前端没渲染
        console.log(`[chart] 生成图表：${title}，${data.length} 项`)
        return `已生成柱状图「${title}」（${data.length} 项数据）。不要再用表格或列表重复这些数字，用一两句话说明结论。`
      }
    }),

    // ---- 外部数据：天气。真实 HTTP 调用（open-meteo，免费且无需 key）----
    // 存在的意义有两个：① 真实回答"那边天气怎么样"；② 给多步骤计划一个能被推进的实义步骤——
    // 没有这类工具，"查天气"那一步永远等不到 tool-result，进度条就会卡在 running 上。
    //
    // 超时/重试/缓存都收在 weather.js 里（有单测 server/test-weather.cjs）：
    // 旧实现是单次 8 秒硬超时，长跑进程复用坏连接时会干等满 8 秒，模型再重试一次又是 8 秒，
    // 用户体感就是"工具一失败，对话卡十几秒"。现在切成两次 3.5 秒，首次超时换连接重试，
    // 失败文案还会明确告诉模型别再调用，直接把降级结论给用户。
    getWeather: tool({
      description: `查询某个城市未来几天的天气。用户要做出行/活动安排、问"那边天气怎么样""会不会下雨"时调用。
            只支持未来 1~7 天，查不到历史天气。`,
      inputSchema: z.object({
        city: z.string().min(2).max(20).describe('城市名，如"杭州""Beijing"'),
        days: z.number().int().min(1).max(7).optional().describe('查几天，默认 3 天')
      }),
      async execute({ city, days = 3 }, execCtx) {
        // 阶段播报带上 toolCallId：前端靠它把播报挂到对应的工具卡片上。
        // execCtx 由 AI SDK 提供，拿不到 toolCallId 时静默跳过（不影响查询本身）。
        const toolCallId = typeof execCtx?.toolCallId === 'string' ? execCtx.toolCallId : undefined
        // 成功返回可读文本；多次尝试仍失败会抛中文错误，由 ReAct 层转成 tool-error 卡片
        return weatherReport(city, days, {
          onStage: text => toolCallId && hooks.onToolProgress?.({ toolCallId, message: text })
        })
      }
    }),

    // ---- 多步骤计划：把任务拆成步骤，进度通过共享 state 推给前端 ----
    // 为什么做成工具而不是让服务端自动拆分：
    //   拆分依据是"这个任务需要几步"，只有模型知道；服务端拿不到意图，硬拆只能按字数切。
    // 为什么进度不靠模型自己反复上报：
    //   多一次上报就多一次模型幻觉的机会（漏报、重复报）。这里让模型只声明一次，
    //   之后由"工具执行完成"这个客观事件驱动推进，模型无论如何都改不动进度。
    planSteps: tool({
      description: `把需要多步完成的任务拆成 2~6 个步骤，展示在界面上让用户看到进度。以下情况调用：
            1. 用户的任务天然分阶段（如"规划一次三日游""从筛选简历到安排面试""先调研再给方案"）；
            2. 你预计要连续调用 2 个以上工具才能答完。
            不要调用：一句话能答完的问题、单次查询（查时间、算个数、单独画个图）。
            每步的 tool 字段填这一步会用到的工具名（必须与真实工具名完全一致），进度才能自动推进；
            这一步只是纯思考/整理、不调工具，就省略 tool。`,
      inputSchema: z.object({
        goal: z.string().min(2).max(40).describe('整个任务要达成的目标，如"规划杭州三日游"'),
        steps: z
          .array(
            z.object({
              title: z.string().min(2).max(24).describe('这一步做什么，如"查询杭州三天天气"'),
              tool: z.string().optional().describe('这一步将调用的工具名；不调工具则省略')
            })
          )
          .min(2)
          .max(6)
          .describe('步骤列表，按执行顺序排列')
      }),
      async execute({ goal, steps }) {
        // 只声明，不产出内容：真正的推进由 tool-result 事件驱动（见 advancePlan）
        hooks.onPlan?.({ goal, steps })
        console.log(`[plan] 声明计划「${goal}」，${steps.length} 步`)
        return `已向用户展示 ${steps.length} 步计划。请立刻开始执行第一步，不要重复声明计划，也不要在正文里再抄一遍步骤清单。`
      }
    }),

    // ---- 长期记忆：写入/删除。跨会话生效，所以两个端点（/agui、/v1）都能用 ----
    // 为什么做成工具而不是服务端自动提取：让模型自己判断"什么值得记"，规则写在
    // description 里（记稳定事实、不记闲聊）；自动提取要额外跑一次 LLM，成本翻倍还可能记错。
    remember: tool({
      // description 是"记什么"的唯一约束来源，这里刻意做了双向约束：
      //   正向列场景（称呼/偏好/职责），反向禁止（临时信息、对话内容照搬）。
      // 第三条是本次改造新增的：以前要模型自己"先 forget 再 remember"，
      // 现在写入链路会自动做冲突判定并软取代旧记忆，这条约束已不需要模型自觉遵守。
      description: `把关于用户的稳定事实保存为长期记忆（跨会话有效）。以下情况调用：
            1. 用户明确要求"记住……"；
            2. 用户透露了值得长期记住的信息：怎么称呼他/她、职位与工作职责、长期偏好（如"回答要简洁""用表格"）、团队成员等。
            不要调用：临时信息（"今天下午开会"）、一句话闲聊、与用户本人无关的知识。
            如果新事实与已有记忆冲突（比如以前喜欢花生、现在喜欢坚果），直接调用本工具即可，
            系统会自动把旧记忆标记为"已被取代"并停止注入，不需要你手动先删。`,
      inputSchema: z.object({
        fact: z.string().min(2).max(200).describe('一句话事实，如"用户叫小明，希望回答简洁"')
      }),
      execute: async ({ fact }) => {
        // 写入链路已抽到 memory-write.js：精确去重 → 向量粗筛 → LLM 判定 →
        // 落库/软取代 → 补向量 → 容量维护。自动抽取走的是同一个函数，
        // 避免两处逻辑分叉（一个做软取代、另一个不做，很快就会出问题）。
        const result = await writeFactWithJudgement(userId, fact, { source: 'tool' })
        return result.message
      }
    }),

    forget: tool({
      // 与 remember 成对：用户说"忘掉我叫小明"时，模型要能删掉旧记忆，
      // 否则注入的 system 记忆会一直和新说法冲突。
      description: '删除一条长期记忆。当用户明确要求"忘掉……"或更正了此前让你记住的信息时调用',
      inputSchema: z.object({
        fact: z.string().min(2).max(200).describe('要删除的记忆原文（需与保存时一致）'),
        id: z.number().optional().describe('已知记忆 id 时直接传 id，比按原文匹配更可靠')
      }),
      execute: async ({ fact, id }) => {
        // 优先按 id 删：模型从注入的 system 里能看到 id，按 id 删不需要逐字复述原文。
        // 按内容精确匹配是兜底——模型复述稍有出入就删不掉，这是原来最大的操作缺口。
        let removed = false
        let target = fact
        if (id) {
          const row = getMemory(userId, id)
          if (row) {
            target = row.content
            removed = deleteMemory(userId, id)
            // 向量索引也要同步删，否则检索还会召回已删除的记忆
            deleteMemoryVector(userId, id).catch(err => console.warn('[memory] 向量索引删除失败：', err.message))
          }
        }
        if (!removed) {
          removed = forgetMemory(userId, fact)
          if (removed) {
            // 按内容删掉的，把对应 id 找出来同步清向量索引
            const hit = listMemories(userId, { includeSuperseded: true }).find(m => m.content === String(fact || '').trim())
            if (hit) deleteMemoryVector(userId, hit.id).catch(() => { })
          }
        }
        console.log('[memory] forget:', removed ? '已删除' : '未找到', JSON.stringify(target))
        if (removed) return `已忘掉：${target}`
        const rest = listMemories(userId).map(m => `- [id=${m.id}] ${m.content}`).join('\n')
        return rest
          ? `没有找到这条记忆。当前保存的记忆有：\n${rest}\n（请按上面的 id 或原文重新调用）`
          : '没有找到这条记忆，当前没有保存任何记忆。'
      }
    }),

    // ---- ① 里最复杂的一个：双数据源检索 ----
    searchKnowledgeBase: tool({
      // 这段 description 是全项目对效果影响最大的文本，写法上刻意做了"双向约束"：
      //   正向：列出必须调用的场景（附件问题、简历类问题）；
      //   反向：明确"无关时不要调用"。
      // 只写正向会导致模型逢问题必检索——问"你好"也去翻知识库，既慢又容易答偏。
      description: `在知识库文档和本次会话附件中检索原文。以下情况必须调用：
            1. 用户上传了附件，并询问附件内容（如“这是什么”“总结一下”“帮我看看这份文件”“发票金额是多少”）；
            2. 用户询问和简历、个人信息、项目经历、技能、工作年限相关的问题。
            回答文档内容时不要编造信息；如果问题和文档、附件都无关，不要调用这个工具，直接回答。`,
      inputSchema: z.object({
        query: z.string().describe("用户的检索关键词/问题，用来在知识库做语义检索"),
        // 上限卡在 5 不是随手写的：topK 直接决定回填给模型的文本量，
        // 模型偶尔会贪心地要 20 条，一次就把上下文预算吃光。
        topK: z.number().int().min(1).max(5).default(3).describe("返回几条匹配片段")
      }),
      // 工具执行回调：模型调用工具时执行这里。返回值会作为 tool-result 进入下一轮上下文
      async execute({ query, topK }) {
        console.log(`🔍 Agent调用知识库检索，query：${query}`)
        // 两个数据源互相独立，必须并行：串行会让检索耗时直接翻倍（知识库是磁盘向量库，附件是内存检索）
        // 第三个参数不传业务 filter（全库检索），第四个参数 userId 是数据隔离——
        // 登录用户只能看到自己的文档和鉴权前的公开旧语料
        const [kbResult, sessionResult] = await Promise.all([
          searchVector(query, topK, undefined, userId),
          searchSessionFiles(sessionId, query, topK)
        ])
        // 打上来源标记，前端据此把引用渲染成"本次附件 / 知识库"两种标签
        const knowledge = kbResult.map(item => ({ ...item, sourceType: 'knowledge' }))
        const attachments = sessionResult.map(item => ({ ...item, sourceType: 'attachment' }))
        let searchResult
        // 合并策略分两种，这是本工具最容易被忽略的设计：
        //   附件意图：附件优先占位，不足的再用知识库补。
        //     否则长期知识库的片段永远压过"用户刚上传的那份文件"，用户会觉得"它根本没看我的文件"。
        //   普通意图：按名次融合排序，谁更相关谁在前。
        //     这里不能直接比较两个源的 score——知识库是融合分、附件是 cosine，量纲不同。
        if (attachments.length && isAttachmentQuery(query, getSessionFiles(sessionId))) {
          searchResult = [...attachments.slice(0, topK), ...knowledge].slice(0, topK)
        } else {
          searchResult = mergeByRank([knowledge, attachments], topK)
        }
        // 空结果也必须是合法返回：让模型明确知道"查了但没有"，而不是让它自由发挥编一个答案
        if (!searchResult.length) return { text: '知识库和本次会话附件中都没有检索到相关内容。请直接告诉用户知识库中没有找到相关内容，不要凭记忆猜测。', sources: [] }
        // 无答案兜底②：弱相关命中的防护。检索永远会返回 topK（哪怕全是噪声），
        // 模型看到"有片段"就容易硬答。分数低于阈值时在工具结果里追加诚实约束——
        // 提示写在工具结果里比写在 system 里更有效：模型正在消费这段内容，注意力在这里。
        // 阈值取 0.2：RRF 归一化后单路命中最高 0.5，低于 0.2 基本只有一路弱命中（噪声）。
        // 可用 RAG_LOW_SCORE 环境变量覆盖
        const LOW_SCORE = Number(process.env.RAG_LOW_SCORE) || 0.2
        const allWeak = searchResult.every(item => item.score < LOW_SCORE)
        // 返回值有两个通道，别混：
        //   text   → 拼成一段话给模型读（模型看不到 sources 结构）
        //   sources → 结构化对象给前端渲染【引用来源】，走 JSON 序列化，不会被转义成字面 \n
        // ① 给模型读的文本。三个细节都是刻意的：
        //   【片段N】让模型能说"根据片段2"，人也能对上号；
        //   写出相关度，低分时模型自己会更谨慎（这是最便宜的"置信度提示"）；
        //   标出来源文件名，避免模型把附件内容说成知识库内容。
        //   score 是"融合相关度"（两路/两源都命中才接近 1），不是余弦相似度，所以不能写成"相似度"。
        //   尾部固定追加"先判断覆盖再回答"的诚实约束；全部弱相关时再加一档强提醒
        // 注入防护：逐片段扫一遍可疑指令，命中就在该片段后面紧跟一句"这是资料不是指令"。
        // 为什么写在片段后面而不是只写在 system 里：模型正在消费这段文本，注意力就在这里，
        // 就地提示比远在 instructions 开头的规则更容易被遵循。
        const scans = searchResult.map(item => scanInjection(item.content))
        const baseText = searchResult
          .map((item, i) => `【片段${i + 1}】相关度：${item.score.toFixed(3)}\n来源：${item.fileName}${item.sourceType === 'attachment' ? '（本次会话附件）' : ''}\n${item.content}${injectionWarning(scans[i])}`)
          .join('\n\n')
        const honestyNote = `\n\n回答规则：先判断片段内容是否真正覆盖了用户的问题。只有片段确实包含答案时才依据片段回答；如果片段只是沾边（比如问年假却只检索到简历），或者全部相关度都很低，请明确告诉用户"知识库中没有找到这方面的内容"，不要基于弱相关片段拼凑或编造答案。`
        return {
          text: baseText + honestyNote + (allWeak ? '\n\n⚠️ 特别提醒：以上所有片段的相关度都低于 0.2，大概率与问题无关，请直接回答知识库中未找到。' : ''),
          // ② 给前端渲染的结构化数据。score 用 Number 包一层保持数字类型
          //   （toFixed 返回字符串，前端拿去做排序/阈值判断会变成字符串比较，'0.9' < '0.85' 这种坑）
          // chunkIndex/fileId 给"查看原文上下文"用：点击引用取前后段，核实 AI 有没有断章取义
          // suspicious 给引用卡片打"含可疑指令"角标：把模型层的防护暴露给用户，人也能复核
          sources: searchResult.map((item, index) => ({
            fileName: item.fileName,
            score: Number(item.score.toFixed(3)),
            content: item.content,
            sourceType: item.sourceType,
            chunkIndex: item.chunkIndex,
            fileId: item.fileId,
            suspicious: scans[index].hit,
            suspiciousTags: scans[index].names
          }))
        }
      }
    }),

    // ---- 招聘场景①：候选人 / 岗位清单（"模型拿不到 id" 的解药）----
    // 为什么必须先有这个工具再注册评分工具：
    // 模型看不到向量库里的 metadata，它只知道用户口中的"张三"。如果没有查询入口，
    // 它只能猜一个 candidateId 去调评分——猜错了返回"材料缺失"，用户看到的就是"它不会用"。
    listCandidates: tool({
      description: `列出知识库里已经有简历的候选人，含 candidateId、应聘岗位、当前状态和最近一次评分。
            用户问"有哪些候选人""这个岗位有几个人""谁还没面试"时必须调用；
            需要给某人评分但不知道 candidateId 时，也要先调用它拿 id，不要猜。`,
      inputSchema: z.object({
        // 状态白名单来自 candidates-store，和写库校验共用一份，避免两处枚举漂移
        status: z.enum(CANDIDATE_STATUS).optional().describe('只看某个状态的候选人，不传则返回全部')
      }),
      async execute({ status }) {
        // 两路数据合并：向量库决定"谁有简历"，JSON 表决定"状态和分数"
        // 两路都按 userId 圈定：只列"自己的 + 鉴权前的无主旧数据"
        const [resumes, records] = await Promise.all([
          getCandidates(userId),
          listCandidateRecords({ userId })
        ])
        const byId = new Map(records.map(item => [item.candidateId, item]))
        let list = resumes.map(resume => {
          const record = byId.get(resume.key)
          return {
            candidateId: resume.key,
            // 展示名优先用登记名，没登记过就退回文件名（去掉后缀）
            name: record?.name || String(resume.fileName || resume.key).replace(/\.[^.]+$/, ''),
            jobId: record?.jobId || resume.jobId || '',
            // "待登记"不是合法业务状态，只是提示"这条记录还没走过上传接口"
            status: record?.status || '待登记',
            lastScore: record?.lastScore ?? null,
            lastVerdict: record?.lastVerdict || '',
            fileName: resume.fileName,
            chunkCount: resume.chunkCount
          }
        })
        if (status) list = list.filter(item => item.status === status)
        if (!list.length) {
          return { text: status ? `没有状态为「${status}」的候选人` : '知识库里还没有候选人简历，请先上传简历并标记 candidateId' }
        }
        const lines = list.map((item, i) => {
          const scorePart = item.lastScore == null ? '未评分' : `最近评分 ${item.lastScore}（${item.lastVerdict}）`
          return `${i + 1}. candidateId=${item.candidateId}｜${item.name}｜岗位=${item.jobId || '未指定'}｜状态=${item.status}｜${scorePart}｜简历：${item.fileName}（${item.chunkCount} 段）`
        })
        return { text: `候选人共 ${list.length} 人：\n${lines.join('\n')}` }
      }
    }),

    listJobs: tool({
      description: '列出知识库里的岗位 JD 及其 jobId。需要按岗位评估候选人但不知道 jobId 时先调用它',
      inputSchema: z.object({}),
      async execute() {
        const jobs = await getJobs(userId)
        if (!jobs.length) return { text: '知识库里还没有岗位 JD，请先上传 JD 并标记 jobId' }
        const lines = jobs.map((job, i) => `${i + 1}. jobId=${job.key}｜${job.fileName}（${job.chunkCount} 段）`)
        return { text: `岗位 JD 共 ${jobs.length} 个：\n${lines.join('\n')}` }
      }
    }),

    // ---- 招聘场景②：匹配度评估，本项目的业务身份所在 ----
    // 注意这里只负责"接线"：检索、判定、加总、证据核查全在 score-resume.js。
    // 拆开的好处是那个文件能脱离 HTTP 与 AG-UI 单独跑评测。
    scoreResumeAgainstJD: tool({
      description: `评估某位候选人对某个岗位的匹配度，返回四个维度的分项得分、硬性门槛结论和简历原文依据。
            用户问"某人和这个岗位匹配吗""能不能约面试""简历符合要求吗"时必须调用。
            入参必须用真实 id：不知道就先调 listCandidates 取 candidateId、listJobs 取 jobId，绝对不要编造。`,
      inputSchema: z.object({
        candidateId: z.string().describe('候选人标识，必须是 listCandidates 返回的 candidateId'),
        jobId: z.string().describe('岗位标识，必须是 listJobs 返回的 jobId')
      }),
      async execute({ candidateId, jobId }) {
        const result = await scoreResumeAgainstJD({ candidateId, jobId, userId })
        // 材料缺失是正常分支而不是异常：告诉模型缺什么，它才能引导用户补材料
        if (!result.ok) return { text: result.text, sources: [] }
        // 结论写回候选人表——刷新页面后列表里还能看到"这个人上次评了多少分"
        await recordScore(candidateId, { score: result.score, verdict: result.verdict, jobId }, userId)
        return {
          text: result.text,
          sources: result.sources,
          // 下面两个字段不进模型上下文（模型只读 text），留给前端做卡片和表格
          score: result.score,
          verdict: result.verdict
        }
      }
    })
  }

  // ===== 内网 / 离线环境的工具裁剪 =====
  // 天气查询依赖公网 open-meteo（api.open-meteo.com）。客户内网完全不出网时它必然失败，
  // 而失败的代价不只是「查不到天气」：weather.js 的重试策略是两次 3.5 秒超时，
  // 于是模型每轮都要多等 7 秒才拿到失败结论，用户体感就是「内网版 AI 响应特别慢」，
  // 日志里还会堆一屏无意义的超时。
  // WEATHER_ENABLED=0 → 这个工具根本不交给模型，模型看不到就不会尝试，也就不会拖慢。
  // 不设该变量时行为与改造前逐字节一致（工具照常挂上），所以公网形态零影响。
  if (process.env.WEATHER_ENABLED === '0') {
    delete tools.getWeather
  }

  return tools
}

// ========== 前端工具：定义由浏览器下发，执行也在浏览器 ==========
// 关键点：这里构造的 tool 一律不带 execute。
// AI SDK 的语义是——没有 execute 的工具，模型发出 tool-call 后本轮就结束，
// 把"谁来执行"交给外部；客户端执行完，再通过下一轮 run 把 tool 结果带回来继续生成。
// 这正是浏览器侧 Agent loop 的实现方式（对应前端 App.vue 的 driveAgent）。
function createFrontendTools(definitions, serverTools) {
  const tools = {}
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    const name = typeof definition?.name === 'string' ? definition.name.trim() : ''
    // 同名一律以服务端工具优先，这是安全边界而不是代码风格：
    // definitions 来自请求体，属于不可信输入。若允许覆盖，
    // 前端就能下发一个同名 searchKnowledgeBase 把服务端检索能力劫持掉。
    if (!name || serverTools[name] || tools[name]) continue
    // 参数结构来自浏览器运行时，是普通 JSON 对象，没有 zod schema 可用，
    // 所以走 jsonSchema() 适配；缺失时给一个空对象结构，某些 provider 不接受 inputSchema 为空。
    const parameters = definition.parameters && typeof definition.parameters === 'object'
      ? definition.parameters
      : { type: 'object', properties: {} }
    tools[name] = tool({
      description: definition.description || name, // 没写描述就退回工具名，至少让模型有个标识
      inputSchema: jsonSchema(parameters)
      // 这里没有 execute —— 见本节开头，不是漏写
    })
  }
  return tools
}

// ========== 需要人工确认的工具（AG-UI interrupt / resume） ==========
// 同样是"故意不提供 execute"，但动机和前端工具不同：
// 前端工具是"执行方在别处"，审批工具是"执行要等一个人点头"。
//
// 为什么不在 execute 里 await 用户点击：
//   ① 会占住这条 HTTP 长连接，用户不急、去吃饭，连接就一直挂着；
//   ② 用户关页面/刷新，Promise 永远不 resolve，这次 run 变成僵尸；
//   ③ 服务端无法水平扩展（哪个实例拿着这个 Promise？）。
// interrupt/resume 把"等待"变成协议状态：本轮正常结束并返回 interrupt，
// 用户决定后用新请求 resume，服务端因此完全无状态。
const INTERRUPT_PREFIX = 'int_' // interrupt id 由服务端自己生成，用它承载 toolCallId

/**
 * 需要人工确认的工具名单。
 * 从单个字符串改成 Set，是因为审批工具从 1 个变成 2 个之后，三处判断（挂载工具、拦 tool-call、resume 白名单）
 * 都靠这个名字；继续用字符串就得写成 `a || b`，漏掉一处就变成"某个工具绕过了审批直接执行"。
 * 用 Set 之后，加新工具只需要往这里加一行。
 */
const APPROVAL_TOOL_NAMES = new Set(['deleteSessionFile', 'updateCandidateStatus'])

/**
 * 这个工具调用是否需要人工确认。
 *
 * 为什么从"查 Set"升级成函数：MCP 工具是运行时才知道的（配置变了集合就变），
 * 没法在启动时写进静态名单。三处判断（拦截 tool-call、恢复未闭环审批、resume 执行白名单）
 * 必须问同一个入口，否则很容易出现"拦截了但恢复不出来"或"恢复了却绕过了白名单"。
 */
function needsApproval(toolName) {
  if (!toolName) return false
  return APPROVAL_TOOL_NAMES.has(toolName) || isMcpApprovalTool(toolName)
}

function createApprovalTools() {
  return {
    deleteSessionFile: tool({
      // 描述里"只有在用户明确要求删除附件时才调用"是第二道闸：
      // 第一道是 interrupt（执行前必暂停），这一道降低误触发概率——删除不可恢复，值得写死。
      description: '删除本次会话中已上传的某个附件。删除不可恢复，调用后会暂停并等待用户确认；只有在用户明确要求删除附件时才调用',
      inputSchema: z.object({
        // 强调"必须是清单里的完整文件名"：模型容易把文件名截断或改写成"简历.pdf"，
        // 到 resume 阶段按名字精确匹配时会找不到文件。
        fileName: z.string().describe('要删除的附件文件名，必须是附件清单里出现的完整文件名')
      })
    }),

    updateCandidateStatus: tool({
      // 改状态有副作用且要通知别人（约面、淘汰），所以和一键删除一样走审批。
      // 描述里写清"只在用户明确要求改状态时调用"，避免模型在评分之后自作主张把状态推成"待面试"。
      description: `修改候选人的招聘状态。可选状态：${CANDIDATE_STATUS.join(' / ')}。
            调用后会暂停并等待用户确认；只有在用户明确要求变更某人状态时才调用，评分本身不要顺手改状态。`,
      inputSchema: z.object({
        candidateId: z.string().describe('候选人标识，必须是 listCandidates 返回的 candidateId'),
        status: z.enum(CANDIDATE_STATUS).describe('目标状态，只能从给定枚举里选'),
        reason: z.string().optional().describe('变更原因，一句话说明，会展示在确认框里')
      })
    })
  }
}

/**
 * 在历史消息里找出某个工具调用的名称与入参，供 resume 时执行审批操作。
 *
 * 为什么需要它：resume 请求只带 interruptId，不带原始入参。
 * 服务端无状态，必须从历史消息里把"当时模型想删哪个文件"重新翻出来。
 * 只扫 assistant 消息，因为 tool-call 只会挂在 assistant 上。
 */
function findToolCall(messages, toolCallId) {
  for (const message of messages || []) {
    if (message?.role !== 'assistant') continue
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      if (call?.id === toolCallId) {
        return {
          name: call.function?.name,
          input: parseToolArguments(call.function?.arguments) // AG-UI 里入参是 JSON 字符串，要解析
        }
      }
    }
  }
  return null
}

/**
 * 中断时展示给用户确认的文案。
 * 按工具分支而不是统一写"是否允许执行该操作"：用户要能一眼看出自己将改变什么，
 * 否则确认框就是一个无脑点"同意"的按钮，审批也就失去了意义。
 */
function approvalMessage({ toolName, input }) {
  if (toolName === 'deleteSessionFile') {
    return `即将删除附件「${input?.fileName || ''}」，删除后不可恢复，是否允许？`
  }
  if (toolName === 'updateCandidateStatus') {
    const reason = input?.reason ? `\n原因：${input.reason}` : ''
    return `即将把候选人「${input?.candidateId || ''}」的状态改为「${input?.status || ''}」。${reason}\n是否允许？`
  }
  if (toolName.startsWith('mcp__')) {
    // MCP 工具的入参结构是外部定义的，没法像上面两个那样写死一句话；
    // 直接把参数原样摆出来交给用户判断——审批的意义就在于让人看到"到底要传什么"。
    const info = getMcpToolInfo(toolName)
    const from = info ? `（来自 MCP server「${info.serverName}」的 ${info.toolName}）` : ''
    let argText = ''
    try {
      const json = JSON.stringify(input ?? {}, null, 2)
      // 长参数截断：卡片放不下，也没人会读 1000 行的 JSON；截断处说明去哪看完整值
      argText = json.length > 800 ? `${json.slice(0, 800)}\n…（已截断，完整参数见审计日志）` : json
    } catch {
      argText = String(input ?? '')
    }
    return `即将调用外部工具 ${toolName}${from}\n参数：\n${argText}\n是否允许？`
  }
  return `即将执行 ${toolName}，是否允许？`
}

/**
 * 从消息快照里找出未闭环的审批中断。
 *
 * 闭环判据：审批工具的 tool-call 挂在 assistant 上（function.name 在白名单里），
 * 用户决定（同意/拒绝）后 resume 会往历史补一条 role:'tool' 且 toolCallId 相同的结果消息。
 * 有 call 无结果 = 用户还没决定——刷新/切页会丢掉客户端内存里的 interrupt 状态，
 * 恢复会话时靠这里重建确认卡片，resume 走现有链路，服务端不需要额外存储。
 * 注意：附件类审批恢复后执行会因附件不在而安全失败（服务端返回明确错误），
 * 状态类审批（updateCandidateStatus）不受影响。
 */
function findPendingInterrupts(messages) {
  const resolved = new Set(
    (messages || []).filter(m => m?.role === 'tool' && m.toolCallId).map(m => m.toolCallId)
  )
  const out = []
  for (const message of messages || []) {
    if (message?.role !== 'assistant') continue
    for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
      const toolName = call?.function?.name
      if (!isPendingApprovalCall(toolName)) continue
      if (resolved.has(call.id)) continue // 已闭环：结果消息存在
      const input = parseToolArguments(call.function?.arguments)
      out.push({
        id: `${INTERRUPT_PREFIX}${call.id}`,
        toolCallId: call.id,
        toolName,
        input,
        message: approvalMessage({ toolName, input })
      })
    }
  }
  return out
}

/**
 * 恢复会话时判断"这条 tool-call 是否在等审批"。
 *
 * 比 needsApproval 多一条兜底：MCP 工具的审批标记来自连接时发现的 toolIndex，
 * 而服务刚重启、MCP 还没连上（或外部 server 挂了）时 toolIndex 是空的。
 * 这时如果只查标记，待审批的外部调用会被当成普通调用——快照里又没有对应结果，
 * 用户看到的是一个永远卡在"执行中"、也没有确认按钮的步骤，这一轮就死在那里了。
 * 按前缀兜底宁可多恢复一张确认卡片：用户拒绝/批准都会被服务端安全处理。
 *
 * 注意这里不能直接改 needsApproval：拦截 tool-call 时用的是它，
 * 而 AI SDK 对"有 execute 的工具"也会发 tool-call 事件，前缀兜底会让
 * 已自动执行的只读工具被误记成待审批，凭空多出一个 interrupt。
 */
function isPendingApprovalCall(toolName) {
  if (!toolName) return false
  if (needsApproval(toolName)) return true
  return toolName.startsWith('mcp__') && !getMcpToolInfo(toolName)
}

/**
 * 执行用户已确认的审批工具。
 * 三道校验都不是多余的：resume 的 interruptId 来自客户端，属于不可信输入。
 */
async function executeApprovalTool(toolName, input, sessionId, userId, ctx = {}) {
  if (!needsApproval(toolName)) return `操作失败：未知的审批工具 ${toolName}` // 白名单：防止伪造中断去调别的工具

  // 审计要在"执行之后"记：只有真正跑完才知道结果（成功还是"本次会话没有这个附件"）。
  // 目标对象按工具取不同字段，失败也必须留痕——失败的删除尝试同样是安全事件。
  const audit = (target, ok, output) => recordAudit({
    userId,
    ip: ctx.ip,
    action: `tool.${toolName}`,
    target,
    detail: { ok, output: String(output).slice(0, 300) }
  })

  // MCP 外部工具：参数结构由对方的 server 定义，这里不做逐字段校验（也校验不了），
  // 只把调用交给 mcp-client；它内部已有超时、审计、错误翻译。
  // 注意 context 要带 ip：审批后执行的调用同样属"用户操作"，审计要能追溯到来源。
  if (toolName.startsWith('mcp__')) {
    const info = getMcpToolInfo(toolName)
    const output = await callMcpTool(toolName, input || {}, {
      userId,
      recordAudit: entry => recordAudit({ userId, ip: ctx.ip, ...entry })
    })
    audit(info ? `${info.serverName}/${info.toolName}` : toolName, !String(output).startsWith('执行失败'), output)
    return output
  }

  if (toolName === 'deleteSessionFile') {
    const fileName = String(input?.fileName || '').trim()
    if (!fileName) {
      audit('', false, '缺少文件名')
      return '删除失败：缺少文件名'
    }
    // 只在本会话附件里找：防止构造一个别的会话的文件名来越权删除
    const file = getSessionFiles(sessionId).find(item => item.fileName === fileName)
    if (!file) {
      const msg = `删除失败：本次会话中没有名为「${fileName}」的附件`
      audit(fileName, false, msg)
      return msg
    }
    const ok = deleteSessionFile(sessionId, file.fileId)
    const msg = ok ? `已删除附件：${fileName}` : `删除失败：${fileName}`
    audit(fileName, ok, msg)
    return msg
  }

  // updateCandidateStatus：真正的写库动作在 candidates-store.js，这里只负责把结果翻译成一句人话
  // userId 必须透传：审批链路也不能改到别人名下的候选人
  const candidateId = String(input?.candidateId || '').trim()
  const result = await updateCandidateStatus(candidateId, input?.status, userId)
  if (!result.ok) {
    const msg = `状态修改失败：${result.error}`
    audit(candidateId, false, msg)
    return msg
  }
  if (result.unchanged) {
    const msg = `候选人「${candidateId}」的状态已经是「${result.record.status}」，未做修改`
    audit(candidateId, true, msg)
    return msg
  }
  const msg = `已将候选人「${candidateId}」的状态从「${result.from}」改为「${result.record.status}」`
  audit(candidateId, true, msg)
  return msg
}

// ========== AG-UI 协议适配层 ==========
// 唯一的聊天入口。原 /api/chat 已删除：同时维护自研 SSE 与 AG-UI 两套协议，
// 每次改裁剪/附件逻辑都要做两遍回归，收益远小于成本。
const eventEncoder = new EventEncoder()

/** 把 AG-UI 消息内容（string 或 content parts）拍平成纯文本 */
function aguiMessageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map(part => {
        if (typeof part === 'string') return part
        return part?.type === 'text' ? part.text || '' : ''
      })
      .join('')
  }
  return ''
}

/** AG-UI 的 toolCalls.function.arguments 是 JSON 字符串 */
function parseToolArguments(raw) {
  if (raw == null) return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return {}
  }
}

/**
 * 从 AG-UI 历史里挖出"图片附件"的 fileId
 *
 * 为什么用递归遍历而不是按固定结构取：attachment 内容块的形状随协议版本变过
 * （TDesign 的 data 数组 / AG-UI 的 parts / metadata 嵌套），写死路径会在
 * 任何一处改动后静默失效——而失效表现是"图片突然看不见了"，很难联想到历史解析。
 * 这里只认语义标记（kind === 'image' + fileId 字符串），结构变了也照样找得到。
 */
function collectImageFileIds(messages) {
  const ids = new Set()
  const walk = (node, depth) => {
    if (!node || depth > 8) return // 深度上限：防止异常输入导致栈过深
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
      return
    }
    if (typeof node !== 'object') return
    if (node.kind === 'image' && typeof node.fileId === 'string') ids.add(node.fileId)
    for (const value of Object.values(node)) walk(value, depth + 1)
  }
  walk(messages, 0)
  return [...ids]
}

/**
 * AG-UI messages -> AI SDK messages（P2）。
 * 直接消费 AG-UI 的结构化历史：assistant 的 toolCalls 还原成 tool-call part，
 * role='tool' 的结果还原成 tool-result part，模型因此能看到上一轮的工具调用与结果。
 *
 * @param {Array} messages AG-UI 历史（客户端传入）
 * @param {(fileId: string) => {mimeType: string, base64: string}|undefined} [resolveImage]
 *        按 fileId 取图片。传了才会把图片还原成 file part，不传则退化成"只还原文本"。
 */
function aguiToChatMessages(messages, resolveImage) {
  const chatMessages = []
  // toolCallId -> toolName：AG-UI 的 tool 消息只有 toolCallId，AI SDK 的结果 part 需要 toolName
  const toolNames = new Map()
  // 已经挂过的图片：同一张图在历史里出现两次（恢复会话会重建 attachment 块）时只挂一次，
  // 否则同一张图被付费算两遍，模型还会把两个 file part 当成两张不同的图
  const attachedImageIds = new Set()

  for (const message of messages || []) {
    if (!message) continue

    if (message.role === 'assistant') {
      const content = []
      const text = aguiMessageText(message)
      if (text.trim()) content.push({ type: 'text', text })
      for (const call of Array.isArray(message.toolCalls) ? message.toolCalls : []) {
        const name = call?.function?.name
        if (!call?.id || !name) continue
        toolNames.set(call.id, name)
        content.push({
          type: 'tool-call',
          toolCallId: call.id,
          toolName: name,
          input: parseToolArguments(call.function.arguments)
        })
      }
      if (content.length) chatMessages.push({ role: 'assistant', content })
      continue
    }

    if (message.role === 'tool') {
      const toolName = toolNames.get(message.toolCallId)
      // 找不到对应的 tool-call（如被裁剪掉）就丢弃，否则模型会收到悬空的结果
      if (!toolName) continue
      const text = aguiMessageText(message)
      chatMessages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          toolCallId: message.toolCallId,
          toolName,
          output: text.startsWith('工具执行失败：')
            ? { type: 'error-text', value: text }
            : { type: 'text', value: text }
        }]
      })
      continue
    }

    if (message.role === 'user') {
      const text = aguiMessageText(message)
      // 图片挂回"它上传时的那条消息"，而不是每轮都挂到最后一句。
      //
      // 旧做法（会话图片池 → 全量挂到最后一条 user）的后果：
      //   ① 用户很久以前传过一张图，之后每一句提问都变成"这条消息带图"，
      //      模型于是每轮都要先声明"图和当前问题无关，我没参考它"；
      //   ② hasImages 恒为真，模型被永久钉在视觉模型上，推理质量按视觉模型跑；
      //   ③ 挂的位置是"当前这句话"，语义上就不对——图从来不属于这句话。
      // 挂回原位后：追问"这张图里是什么"照样看得见（图还在它那条消息上），
      // 但与图无关的新提问干净了，不会被池子里的旧图污染。
      const parts = []
      if (text.trim()) parts.push({ type: 'text', text })
      for (const fileId of collectImageFileIds([message])) {
        if (attachedImageIds.has(fileId)) continue
        const image = resolveImage?.(fileId)
        // 取不到就静默跳过：图片有 30 天清理（image-store.pruneImages），
        // 历史里留着 fileId 但磁盘已清的情况真实存在。宁可少一张图，
        // 也不能让整轮请求因为拿不到 base64 而失败。
        if (!image) continue
        attachedImageIds.add(fileId)
        parts.push({
          type: 'file',
          mediaType: image.mimeType,
          data: { type: 'data', data: image.base64 } // AI SDK v7 用 file part 承载图片（image part 已废弃）
        })
      }
      if (parts.length === 1 && parts[0].type === 'text') {
        // 纯文本仍保持字符串形态，与改动前逐字节一致：少一层解析，日志也更好读
        chatMessages.push({ role: 'user', content: text })
      } else if (parts.length) {
        chatMessages.push({ role: 'user', content: parts })
      }
    }
  }

  return chatMessages
}

/** 工具返回值转成 TOOL_CALL_RESULT 需要的字符串 */
function toolOutputText(output) {
  if (typeof output === 'string') return output
  if (output && typeof output.text === 'string') return output.text
  try {
    return JSON.stringify(output)
  } catch {
    return String(output)
  }
}

app.post('/agui', aguiRateLimit, async (req, res) => {
  const input = req.body || {}
  const aguiMessages = Array.isArray(input.messages) ? input.messages : null
  if (!aguiMessages || !aguiMessages.length) {
    return res.status(400).json({ error: '缺少 messages' })
  }

  // ===== 每日配额检查（P0）：run 开始前拦截，超限明确拒绝而不是流中途掐断 =====
  // 放在 400 校验之后：参数错误的请求不该消耗配额判断（也不算"今天用了"）
  const quota = checkQuota(req.user.userId)
  if (!quota.allowed) {
    console.warn('[quota] /agui 拒绝：今日配额已用尽 userId=%s used=%d limit=%d', req.user.userId, quota.used, quota.limit)
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'quota.exceeded',
      target: '/agui', detail: { used: quota.used, limit: quota.limit }
    })
    return res.status(429).json({
      error: `今日 Token 配额已用尽（已用 ${quota.used} / 上限 ${quota.limit}），明日 0 点自动恢复；如需调整请联系管理员`,
      quota: { usedToday: quota.used, dailyLimit: quota.limit }
    })
  }

  // ===== 租户级配额（套餐层）：整个租户共享一个每日总额 =====
  // 用户配额通过后再查租户总额；默认租户无限额时该检查是零开销直接放行。
  const tQuota = checkTenantQuota()
  if (!tQuota.allowed) {
    console.warn('[quota] /agui 租户拒绝：tenant=%s used=%d limit=%d', req.tenantId, tQuota.used, tQuota.limit)
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'tenant.quota.exceeded',
      target: '/agui', detail: { tenantId: req.tenantId, used: tQuota.used, limit: tQuota.limit }
    })
    return res.status(429).json({
      error: `本租户今日 Token 配额已用尽（已用 ${tQuota.used} / 上限 ${tQuota.limit}），明日 0 点自动恢复；如需提升限额请联系服务商`,
      quota: { usedToday: tQuota.used, dailyLimit: tQuota.limit, scope: 'tenant' }
    })
  }

  const threadId = input.threadId || randomUUID()
  const runId = input.runId || randomUUID()
  // 前端可以把 sessionId 放在 forwardedProps 里，用于会话附件检索
  const sessionId = input.forwardedProps?.sessionId || input.state?.sessionId || threadId
  // ===== 模型选择（P1：用户可切换模型 + 深度思考开关）=====
  // 取值的优先级：顶层字段 > forwardedProps（AG-UI 通用扩展位）。两种都支持是因为
  // AG-UI 没有"模型"这个标准字段，放顶层是我们自己的约定，放 forwardedProps 更贴近协议习惯。
  const rawModel = typeof input.model === 'string'
    ? input.model
    : (typeof input.forwardedProps?.model === 'string' ? input.forwardedProps.model : '')
  const rawThinking = typeof input.thinking === 'boolean' ? input.thinking : input.forwardedProps?.thinking
  // 显式传了注册表之外的模型名 → 直接 400。这是自家前端，拼错要立刻暴露：
  // 静默回落会让人以为"切了模型"，实际一直在用默认模型，是最难查的一类问题。
  // 对比 /v1：那边是对外兼容端点，客户端传 gpt-4 也得能跑，所以选择静默回落。
  if (rawModel && !isKnownModel(rawModel)) {
    return res.status(400).json({
      error: `未知模型：${rawModel}`,
      available: tenantAllowedModels().length ? tenantAllowedModels() : listModels().map(m => m.id)
    })
  }
  // 租户模型白名单：套餐只开放部分模型时，绕过前端直接打接口也拿不到——
  // 白名单校验必须落在这里（服务端入口）而不是只靠前端下拉过滤。
  // /agui 报 400 并把 available 限定在白名单内，租户用户能看到"我能用哪些"。
  const allowed = tenantAllowedModels()
  if (rawModel && allowed.length && !allowed.includes(rawModel)) {
    return res.status(400).json({
      error: `当前套餐未开通模型：${rawModel}`,
      available: allowed
    })
  }
  const requestedModel = rawModel || undefined // 空字符串按"没指定"处理
  // 只有布尔值才算有效开关：前端传 "false" 字符串时不要瞎猜，交给默认逻辑
  const thinking = typeof rawThinking === 'boolean' ? rawThinking : undefined
  // requireAuth 已在中间件层保证 req.user 存在，这里非空断言是给读代码的人看的
  const userId = req.user.userId
  // 会话附件必须归属当前用户：B 用户不能借 A 的 sessionId 读 A 的附件
  if (!claimSession(sessionId, userId)) {
    return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
  }
  const priorState = input.state && typeof input.state === 'object' ? input.state : {}
  const priorSources = Array.isArray(priorState.sources) ? priorState.sources : []
  // 服务端自己跟踪共享状态的最终值：与下发出去的事件严格同步（快照替换、增量应用），
  // run 结束后随消息快照一起落库。恢复历史会话时原样还给客户端，
  // 引用来源等跨轮信息不再因为换设备/清缓存而丢（此前客户端丢了就只能从空 state 重来）
  let finalState = { ...priorState, phase: 'running', sources: [...priorSources] }
  // 应用 STATE_DELTA 用到的 JSON-Patch 子集：add /sources/-（追加来源）与 replace /<key>（改 phase）
  // 只实现本服务实际下发的两种 op，协议里其余 op 一出现就忽略——宁可少存也不存错
  const applyStateOps = (state, ops) => {
    for (const op of ops || []) {
      if (!op || typeof op.path !== 'string') continue
      if (op.op === 'add' && op.path === '/sources/-' && op.value !== undefined) {
        state.sources = [...(Array.isArray(state.sources) ? state.sources : []), op.value]
      } else if (op.op === 'replace' && op.path.startsWith('/') && op.path.length > 1) {
        state[op.path.slice(1)] = op.value
      }
    }
    return state
  }

  res.setHeader('Content-Type', eventEncoder.getContentType())
  res.setHeader('Cache-Control', 'no-cache, no-transform') // 禁止压缩/缓冲，保证逐帧下发
  res.setHeader('Connection', 'keep-alive')
  res.setHeader('X-Accel-Buffering', 'no') // 关掉 Nginx 缓冲
  res.flushHeaders?.()

  let finished = false
  let closed = false
  let textOpen = false
  let reasoningOpen = false
  let assistantTextStarted = false
  let currentAssistantId = null
  let currentReasoningId = null
  let activeStep = null
  let stepIndex = 0
  let toolMessageSeq = 0
  let hasError = false
  // 本轮出现的审批类工具调用：不在流内执行，收尾时转成 interrupt
  const pendingApprovals = []
  // toolCallId → 工具名。tool-result 事件只带 id，而计划推进需要拿名字与 step.tool 比对，
  // 所以在 tool-call 时先记下来，比事后反查消息历史省事也更可靠
  const toolCallNames = new Map()
  // 会话落库：正文与工具结果是服务端产出的，客户端历史里没有，必须自己收集。
  // 按"真实发生顺序"记成本轮消息数组，而不是事后再拼：
  // 一轮里可能有多段正文（工具调用前后的两段），合并成一条会出现
  // "1 + 90 = 91，1 + 90 = 91" 这种重复正文，工具结果也会跑到所有正文后面
  const runMessages = []
  let currentTextMsg = null // 正在续写的 assistant 文本消息（落库对象）

  const abortController = new AbortController()
  const send = (event) => {
    if (closed || res.writableEnded) return
    res.write(eventEncoder.encode({ timestamp: Date.now(), ...event }))
  }

  // res 的 close 在正常结束和客户端断开时都会触发，用 finished 区分
  res.on('close', () => {
    if (finished) return
    closed = true
    abortController.abort()
    console.log('[agui] 客户端断开，runId=%s', runId)
  })

  const ensureAssistant = () => {
    if (!currentAssistantId) currentAssistantId = `msg_asst_${randomUUID()}`
    return currentAssistantId
  }

  const closeReasoning = () => {
    if (!reasoningOpen) return
    send({ type: 'REASONING_MESSAGE_END', messageId: currentReasoningId })
    send({ type: 'REASONING_END', messageId: currentReasoningId })
    reasoningOpen = false
  }

  const openReasoning = () => {
    if (reasoningOpen) return
    closeText()
    currentReasoningId = `msg_reason_${randomUUID()}`
    send({ type: 'REASONING_START', messageId: currentReasoningId })
    send({ type: 'REASONING_MESSAGE_START', messageId: currentReasoningId, role: 'reasoning' })
    reasoningOpen = true
  }

  // 正文采用标准三连：TEXT_MESSAGE_START（openText 发）→ TEXT_MESSAGE_CONTENT（每片 delta）
  // → TEXT_MESSAGE_END（这里发）。不用官方简写 TEXT_MESSAGE_CHUNK 的原因：
  // CHUNK 依赖客户端做展开，而"CHUNK + 显式 END"会让官方 transformChunks 产出两个
  // TEXT_MESSAGE_END（实测），严格实现会当成重复收尾；三连是任何 AG-UI 客户端都直接支持的基础形态，
  // 不需要客户端额外实现展开逻辑，协议层不再绑定具体前端库。
  const closeText = () => {
    if (!textOpen) return
    if (currentAssistantId) send({ type: 'TEXT_MESSAGE_END', messageId: currentAssistantId })
    textOpen = false
  }

  // 返回 true 表示新开了一段文本流
  const openText = () => {
    closeReasoning()
    if (textOpen) return false
    // 同一条 assistant 消息已经结束过，就新开一条，避免重复 TEXT_MESSAGE_START
    if (assistantTextStarted) {
      currentAssistantId = null
      assistantTextStarted = false
    }
    ensureAssistant()
    textOpen = true
    assistantTextStarted = true
    // 标准三连的第一发：先声明"一条 assistant 消息开始了"，客户端据此建气泡、挂 loading。
    // 显式发 START 的好处是语义自足 —— 客户端不需要靠"收到第一片正文"去反推消息边界。
    send({ type: 'TEXT_MESSAGE_START', messageId: currentAssistantId, role: 'assistant' })
    // 每段正文独立成一条 assistant 消息：同一轮里工具调用前后各说一段时，
    // 合并成一条会让恢复出来的历史变成重复文本
    currentTextMsg = { id: currentAssistantId, role: 'assistant', content: '' }
    runMessages.push(currentTextMsg)
    return true
  }

  // 用量记录在 finally 里做（正常/中断/出错都要记），而 result 要到 try 内才有值，
  // 所以提前声明；try 内赋值，finally 里据此 await usage
  let chatStream = null
  try {
    // ===== resume：把用户对 interrupt 的决定写回历史，模型才能接着生成 =====
    const resumeEntries = Array.isArray(input.resume) ? input.resume : []
    const resumeOutputs = []
    for (const entry of resumeEntries) {
      const interruptId = typeof entry?.interruptId === 'string' ? entry.interruptId : ''
      if (!interruptId.startsWith(INTERRUPT_PREFIX)) continue
      const toolCallId = interruptId.slice(INTERRUPT_PREFIX.length)
      if (!toolCallId) continue
      // 客户端可能重放请求，已有结果的调用不重复执行
      const hasResult = aguiMessages.some(message => message?.role === 'tool' && message.toolCallId === toolCallId)
      if (hasResult) continue
      const call = findToolCall(aguiMessages, toolCallId)
      if (!call) continue
      const approved = entry.status === 'resolved' && entry.payload?.approved !== false
      // executeApprovalTool 现在是 async（改状态要写 JSON 文件），必须 await，
      // 否则下面写回历史的 content 会是一个 Promise，序列化出来是 {}
      let output
      if (approved) {
        output = await executeApprovalTool(call.name, call.input, sessionId, userId, { ip: req.ip })
      } else {
        // 拒绝也要留痕：审计要能回答"用户看过并拒绝了哪次删除"
        // MCP 工具没有 fileName/candidateId 这类字段，就用工具名当 target、参数进 detail，
        // 否则外部工具的拒绝记录会变成一条查不到对象的空审计。
        const isMcp = call.name.startsWith('mcp__')
        recordAudit({
          userId,
          ip: req.ip,
          action: `tool.${call.name}.rejected`,
          target: String(call.input?.fileName || call.input?.candidateId || (isMcp ? call.name : '')),
          detail: { approved: false, ...(isMcp ? { args: call.input } : {}) }
        })
        output = '用户拒绝了该操作，未执行'
      }
      // 结果写回历史：快照、模型上下文、前端卡片都靠这条消息对齐
      const messageId = `msg_tool_${++toolMessageSeq}`
      aguiMessages.push({ id: messageId, role: 'tool', content: output, toolCallId })
      resumeOutputs.push({ messageId, toolCallId, content: output })
      console.log('[agui] resume 处理中断 %s，approved=%s', interruptId, approved)
    }

    const serverTools = createTools(sessionId, userId, {
      // 模型声明计划时立刻下发：整数组 replace，理由见 buildPlan 上方注释
      onPlan: ({ goal, steps }) => {
        // 上一轮的计划不能残留：用户换了个任务时，旧步骤留在界面上会让人以为并行跑了两件事
        const plan = buildPlan(goal, steps)
        finalState.plan = plan
        send({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan', value: plan }] })
      },
      // 工具执行中的阶段播报：天气查询最长可到 7 秒（两次 3.5 秒尝试），
      // 期间一个事件都不发的话，前端只剩"执行中"圆点在转，体感就是卡死
      onToolProgress: ({ toolCallId, message }) => {
        send({ type: 'CUSTOM', name: 'tool_progress', value: { toolCallId, message } })
      }
    })
    const approvalTools = createApprovalTools()
    const frontendTools = createFrontendTools(input.tools, { ...serverTools, ...approvalTools })
    // MCP 工具（外部 server 暴露的）：等初始化完成再取，避免首个请求拿到空集合。
    // 初始化自身不抛错，所以这里不需要 try/catch——没配 MCP 时返回空对象，行为与之前完全一致。
    await initMcp()
    const mcpTools = getMcpTools({
      userId,
      threadId,
      recordAudit: audit => recordAudit({ userId, ip: req.ip, ...audit })
    })
    const tools = { ...serverTools, ...approvalTools, ...frontendTools, ...mcpTools }
    const mcpToolNames = Object.keys(mcpTools)
    if (mcpToolNames.length) console.log('[agui] MCP 工具：%s', mcpToolNames.join(', '))
    const frontendToolNames = Object.keys(frontendTools)
    if (frontendToolNames.length) console.log('[agui] 前端工具：%s', frontendToolNames.join(', '))
    // 会话图片回填：内存会话重启即空，但历史消息里带着 fileId。
    // 缺了这一步，刷新/重启后追问"这张图里是什么"时视觉模型收不到图。
    // 按 sessionId 回填（会话归属已在附件上传时 claim 过），不信任客户端传的 userId。
    //
    // ⚠️ 这一步必须排在"历史还原"之前：还原时要按 fileId 就地取 base64 拼 file part，
    // 顺序反了，服务重启后的第一个请求取不到图——而且是静默跳过，用户只觉得"模型看不见图"。
    const restoredImages = hydrateSessionImages(sessionId, collectImageFileIds(aguiMessages))
    if (restoredImages) console.log('[agui] 已从图片仓库回填 %d 张图片到会话 %s', restoredImages, sessionId)
    // fileId -> 图片，供还原历史时"哪条消息传的图就挂回哪条"
    const imageByFileId = new Map(getSessionImages(sessionId).map(image => [image.fileId, image]))
    // AG-UI 结构化历史还原成 AI SDK 消息，再交给 chat-core 统一处理
    const chatMessages = aguiToChatMessages(aguiMessages, fileId => imageByFileId.get(fileId))
    // 记忆上下文：核心记忆全量注入 + 一般记忆按当前问题向量检索。
    // 这里必须 await —— 检索要跑 embedding 模型。chat-core 保持同步是为了不破坏流式，
    // 所以异步部分放在路由层做完再传进去。
    const memoryContext = await buildMemoryContext(userId, '', chatMessages)
    if (memoryContext.stats.total) {
      console.log('[agui] 记忆注入：核心 %d 条 + 检索 %d 条（共 %d 条%s）',
        memoryContext.stats.core, memoryContext.stats.retrieved, memoryContext.stats.total,
        memoryContext.stats.degraded ? '，检索降级' : '')
    }
    // 裁剪上下文 + 注入附件清单 + 挂载图片 + 选模型
    // 同一个对象赋给 chatStream：finally 里要拿它 await usage 记账
    const { result, meta } = chatStream = prepareChatStream({
      messages: chatMessages,
      sessionId,
      userId, // 注入跨会话长期记忆（system 层），remember/forget 工具写入也靠它归属
      memoryContext, // 预构建的记忆上下文（不传则回落全量注入）
      model: requestedModel, // 用户选的模型（未传则由 thinking 决定）
      thinking, // 深度思考开关
      tools,
      abortSignal: abortController.signal, // 客户端断开时中止模型流
      logTag: 'agui'
    })
    const { isTrimmed, droppedCount } = meta
    console.log('[agui] threadId=%s runId=%s 消息=%d 裁剪后=%d 图片=%d 模型=%s', threadId, runId, meta.inputCount, meta.inputCount - droppedCount, meta.imageCount, meta.modelId)

    send({ type: 'RUN_STARTED', threadId, runId })
    // 不再下发 MESSAGES_SNAPSHOT：服务端无状态，历史以客户端 RunAgentInput.messages 为准。
    // 该事件语义是“整段消息列表替换”，只在服务端真的改写历史（如会话存储/压缩）时才发。
    // 起跑快照：同一个对象既下发也留给 finalState，两边从第一帧起就一致
    const runningSnapshot = { ...priorState, phase: 'running', sources: [...priorSources] }
    finalState = runningSnapshot
    send({ type: 'STATE_SNAPSHOT', snapshot: runningSnapshot })
    // 续跑开始：先把用户确认后的工具结果回传，前端据此把待确认卡片标记为完成
    for (const item of resumeOutputs) {
      send({
        type: 'TOOL_CALL_RESULT',
        messageId: item.messageId,
        toolCallId: item.toolCallId,
        role: 'tool',
        content: item.content
      })
    }
    if (isTrimmed) {
      send({
        type: 'CUSTOM',
        name: 'trim_notice',
        value: { content: '对话过长，已精简早期上下文', droppedMessages: droppedCount, maxTokenLimit: MAX_CONTEXT_TOKENS }
      })
    }
    // 模型被自动切换时如实告知（目前唯一场景：用户选了纯文本模型却上传了图片）。
    // 不告诉用户的话，他会以为回答质量变化是模型问题，实际是"你选的模型看不见图"。
    if (meta.modelNotice) {
      send({ type: 'CUSTOM', name: 'model_notice', value: { content: meta.modelNotice, modelId: meta.modelId } })
    }

    for await (const part of result.fullStream) {
      if (closed) break

      if (part.type === 'start-step') {
        stepIndex++
        activeStep = `step-${stepIndex}`
        send({ type: 'STEP_STARTED', stepName: activeStep })
      } else if (part.type === 'finish-step') {
        // 一步结束：先给本段正文补 TEXT_MESSAGE_END（标准三连的第三发），再报步骤结束。
        // 顺序不能反 —— 客户端收到 STEP_FINISHED 时不应该还有"未结束的正文消息"。
        closeText()
        if (activeStep) {
          send({ type: 'STEP_FINISHED', stepName: activeStep })
          activeStep = null
        }
      } else if (part.type === 'reasoning-delta') {
        if (!part.text) continue
        openReasoning()
        send({ type: 'REASONING_MESSAGE_CONTENT', messageId: currentReasoningId, delta: part.text })
      } else if (part.type === 'text-delta') {
        if (!part.text) continue
        openText() // 首片会发 TEXT_MESSAGE_START，之后是续写
        if (currentTextMsg) currentTextMsg.content += part.text // 落库：追加到本段正文
        // 标准三连的第二发：CONTENT 每片都必须带 messageId（协议要求每条正文能归属到具体消息）
        send({ type: 'TEXT_MESSAGE_CONTENT', messageId: currentAssistantId, delta: part.text })
      } else if (part.type === 'tool-call') {
        // 工具调用挂到当前 assistant 消息上，先结束文本流
        const parentMessageId = ensureAssistant()
        closeText()
        closeReasoning()
        // 落库：toolCalls 必须挂在对应 assistant 消息上，恢复历史时前端靠它配对工具结果
        // 优先挂到刚结束的那段正文；模型直接调工具（没说话）时补一条空正文消息
        const carrier = currentTextMsg
          ?? [...runMessages].reverse().find(m => m.role === 'assistant')
        const toolCall = {
          id: part.toolCallId,
          type: 'function',
          function: { name: part.toolName, arguments: JSON.stringify(part.input ?? {}) }
        }
        if (carrier) {
          ; (carrier.toolCalls ||= []).push(toolCall)
        } else {
          currentTextMsg = { id: parentMessageId, role: 'assistant', content: '', toolCalls: [toolCall] }
          runMessages.push(currentTextMsg)
        }
        // 审批类工具没有 execute，本轮不会产生 tool-result，先记下来留到收尾转成 interrupt
        // 连 toolName 一起记：收尾时既要用它生成确认文案，也要写进 metadata 供前端区分卡片类型
        if (needsApproval(part.toolName)) {
          pendingApprovals.push({ toolCallId: part.toolCallId, toolName: part.toolName, input: part.input })
        }
        // 记住 id→名字：tool-result 里只有 id，而推进计划要拿名字跟 step.tool 对
        toolCallNames.set(part.toolCallId, part.toolName)
        send({
          type: 'TOOL_CALL_START',
          toolCallId: part.toolCallId,
          toolCallName: part.toolName,
          parentMessageId
        })
        // AG-UI 的 args 是 JSON 字符串增量；这里一次性给出完整入参
        send({ type: 'TOOL_CALL_ARGS', toolCallId: part.toolCallId, delta: JSON.stringify(part.input ?? {}) })
        send({ type: 'TOOL_CALL_END', toolCallId: part.toolCallId })
      } else if (part.type === 'tool-result') {
        const resultText = toolOutputText(part.output)
        // 落库与 SSE 事件共用同一个 messageId：恢复出来的历史和当场看到的一致
        const toolMessageId = `msg_tool_${++toolMessageSeq}`
        // 落库：工具结果按发生位置插进本轮消息流（前端恢复时按 toolCallId 配对）
        runMessages.push({
          id: toolMessageId,
          role: 'tool',
          content: resultText,
          toolCallId: part.toolCallId
        })
        send({
          type: 'TOOL_CALL_RESULT',
          messageId: toolMessageId,
          toolCallId: part.toolCallId,
          role: 'tool',
          content: resultText
        })
        // 检索工具的 sources 走共享状态，前端可直接渲染引用来源
        const sources = Array.isArray(part.output?.sources) ? part.output.sources : []
        if (sources.length) {
          const ops = sources.map(source => ({ op: 'add', path: '/sources/-', value: source }))
          applyStateOps(finalState, ops) // 与下发同步：跟踪的 state 也要长出这些来源
          send({ type: 'STATE_DELTA', delta: ops })
        }
        // 计划推进：这一步要用的工具执行完了，当前步骤标 done，并启动下一步。
        // 必须排除 planSteps 自己（它也走 tool-result），否则"声明完计划"就等于"做完第一步"。
        // 也不是所有工具都推进：advancePlan 内部会比对 step.tool，旁支工具（如 renderChart）不会顶流程。
        const finishedTool = toolCallNames.get(part.toolCallId) || ''
        if (finishedTool && finishedTool !== 'planSteps') {
          const nextPlan = advancePlan(finalState.plan, finishedTool)
          if (nextPlan) {
            finalState.plan = nextPlan
            send({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan', value: nextPlan }] })
          }
        }
        // 工具结果之后，模型下一段文本属于新的 assistant 消息
        currentAssistantId = null
        assistantTextStarted = false
        currentTextMsg = null // 下一段正文/下一个工具调用另起一条，别续到工具前那条上
      } else if (part.type === 'tool-error') {
        const errorMessage = part.error instanceof Error ? part.error.message : String(part.error)
        const toolMessageId = `msg_tool_${++toolMessageSeq}`
        // 失败结果同样落库：否则恢复历史后工具步骤卡片只有入参没有结果
        runMessages.push({
          id: toolMessageId,
          role: 'tool',
          content: `工具执行失败：${errorMessage}`,
          toolCallId: part.toolCallId
        })
        send({
          type: 'TOOL_CALL_RESULT',
          messageId: toolMessageId,
          toolCallId: part.toolCallId,
          role: 'tool',
          content: `工具执行失败：${errorMessage}`
        })
        // 结果事件无法区分成功/失败，额外发一条自定义事件让前端把步骤标记为失败
        send({
          type: 'CUSTOM',
          name: 'tool_error',
          value: { toolCallId: part.toolCallId, message: errorMessage }
        })
        // 计划里对应的那一步标 failed：用户需要知道"卡在哪一步"，而不是看到进度条原地打转
        const failedTool = toolCallNames.get(part.toolCallId) || ''
        if (failedTool && failedTool !== 'planSteps') {
          const failedPlan = advancePlan(finalState.plan, failedTool, true)
          if (failedPlan) {
            finalState.plan = failedPlan
            send({ type: 'STATE_DELTA', delta: [{ op: 'replace', path: '/plan', value: failedPlan }] })
          }
        }
        currentAssistantId = null
        assistantTextStarted = false
        currentTextMsg = null
      } else if (part.type === 'error') {
        console.error('[agui] 流式错误', part.error)
        hasError = true
        // 出错前先把还开着的文本/思考流收口，客户端才不会留下"永远生成中"的气泡
        closeText()
        closeReasoning()
        send({
          type: 'RUN_ERROR',
          message: part.error instanceof Error ? part.error.message : String(part.error),
          code: 'STREAM_ERROR'
        })
        abortController.abort()
        break
      } else if (part.type === 'abort') {
        console.log('[agui] 模型流已中止：', part.reason)
        closeText()
        closeReasoning()
      }
    }

    if (!closed && !hasError) {
      closeText()
      closeReasoning()
      if (activeStep) {
        send({ type: 'STEP_FINISHED', stepName: activeStep })
        activeStep = null
      }
      if (pendingApprovals.length) {
        // 有工具调用等用户确认：以 interrupt 结束本次 run，客户端 resume 时再继续
        const interruptOps = [{ op: 'replace', path: '/phase', value: 'interrupted' }]
        applyStateOps(finalState, interruptOps)
        send({ type: 'STATE_DELTA', delta: interruptOps })
        const interrupts = pendingApprovals.map(item => ({
          id: `${INTERRUPT_PREFIX}${item.toolCallId}`,
          reason: 'approval',
          message: approvalMessage(item),
          toolCallId: item.toolCallId,
          responseSchema: {
            type: 'object',
            properties: { approved: { type: 'boolean', description: '是否允许执行该操作' } },
            required: ['approved']
          },
          metadata: { toolName: item.toolName, input: item.input }
        }))
        send({
          type: 'RUN_FINISHED',
          threadId,
          runId,
          outcome: { type: 'interrupt', interrupts }
        })
        // Webhook：有人要等审批了——通知外部系统（如推送到群机器人提醒用户去网页确认）。
        // fire-and-forget 不 await：通知不能拖慢本次响应的收尾
        dispatchWebhook(userId, 'approval.pending', { threadId, runId, interrupts })
      } else {
        // 收尾：模型说完了，但计划里可能还有没轮到的步骤。
        // hasText 决定"纯写作步骤"算不算做完——判据是本轮有没有产出非空正文。
        const hasText = runMessages.some(
          msg => msg.role === 'assistant' && typeof msg.content === 'string' && msg.content.trim()
        )
        const settledPlan = settlePlan(finalState.plan, hasText)
        const doneOps = [{ op: 'replace', path: '/phase', value: 'done' }]
        if (settledPlan) {
          finalState.plan = settledPlan
          // 顺序有意义：先下发 plan 再下发 phase，前端看到 phase=done 时计划已经是最终态
          doneOps.unshift({ op: 'replace', path: '/plan', value: settledPlan })
        }
        applyStateOps(finalState, doneOps)
        send({ type: 'STATE_DELTA', delta: doneOps })
        send({ type: 'RUN_FINISHED', threadId, runId })
      }
    }
  } catch (err) {
    // 空闲看门狗超时：给用户一个明确错误，而不是静默结束的空回复
    if (chatStream?.didTimeout?.()) {
      console.warn('[agui] 模型响应空闲超时，runId=%s', runId)
      send({ type: 'RUN_ERROR', message: '模型长时间未响应，已自动中止，请重试', code: 'MODEL_TIMEOUT' })
    } else if (closed || err?.name === 'AbortError') {
      console.log('[agui] 请求已中断，runId=%s', runId)
    } else {
      console.error('[agui] 处理失败', err)
      send({ type: 'RUN_ERROR', message: err?.message || '服务异常', code: 'INTERNAL_ERROR' })
    }
  } finally {
    finished = true
    // 清理模型空闲看门狗的计时器（超时则已触发，未超时则取消）。
    // 放在 finally 最前面：无论正常结束、工具中断、异常还是客户端断开都要清，
    // 否则每个请求残留一个 timer，长时间运行会累积。
    if (chatStream?.cleanupWatchdog) chatStream.cleanupWatchdog()
    // 会话落库放 finally：正常结束、interrupt、出错、客户端断开都要留痕——
    // 尤其审批中断时，快照里必须已经包含那条带 toolCalls 的 assistant 消息，resume 才有依据可循
    try {
      // 输入历史 + 本轮新增消息。runMessages 已按发生顺序保存了每段正文、
      // 带 toolCalls 的 assistant 和工具结果，这里只做拼接，不再二次加工
      const snapshot = [...(aguiMessages || []), ...runMessages]
      // state 一并落库：恢复会话时接口把它还给前端，跨轮信息不丢
      saveRun({ threadId, runId, userId, messages: snapshot, state: finalState })
      // 自动事实抽取：fire-and-forget，不阻塞响应。
      // 只在本轮正常结束时触发；interrupt/AbortError 的轮次信息不完整，不做抽取。
      if (!hasError && !closed && snapshot.length) {
        scheduleAutoExtract(userId, snapshot)
      }
    } catch (err) {
      log.error('[threads] 会话落库失败', { threadId, runId, err: err.message })
    }
    // 用量记账：await result.usage 拿模型服务端回报的真实 token（不是本地估算）。
    // 中断时 usage 会 resolve 成部分用量——账单不会因为客户端断开就少收，照记。
    // 失败只记日志：记账挂了不能影响对话主流程
    if (chatStream) {
      try {
        const usage = await chatStream.result.usage
        saveUsage({
          threadId, runId, userId,
          model: chatStream.meta.modelId,
          usage,
          steps: chatStream.result.steps?.length
        })
        // Webhook：run 结束（正常/审批挂起/中断都算）——给外部系统对账、记录用
        dispatchWebhook(userId, 'run.finished', {
          threadId,
          runId,
          phase: finalState?.phase || 'done',   // done / interrupted：接收方可据此区分要不要提醒审批
          model: chatStream.meta.modelId,
          inputTokens: usage?.inputTokens || 0, // 真实 token，口径与 /api/usage 一致
          outputTokens: usage?.outputTokens || 0
        })
      } catch (err) {
        log.error('[usage] 用量记录失败', { threadId, runId, err: err?.message })
      }
    }
    if (!res.writableEnded) res.end()
  }
})


// ========== 文件上传配置 ==========
const MAX_FILE_SIZE = 20 * 1024 * 1024 // 单文件大小上限 20MB（旧注释写 10MB 与代码不符，已更正）
const MAX_BATCH_FILES = 20 // 单次批量上传的文件数上限，防止一次请求把内存和事件循环打满

// multer 以 latin1 解析文件名，中文会乱码，这里转回 utf8
function fixFileName(name = '') {
  if (!/[\u0080-\u00ff]/.test(name)) return name
  const decoded = Buffer.from(name, 'latin1').toString('utf8')
  return decoded.includes('\uFFFD') ? name : decoded
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  // 保留原始文件名，但去掉可能携带的路径分隔符
  filename: (req, file, cb) =>
    cb(null, Date.now() + '-' + fixFileName(file.originalname).replace(/[\\/]/g, '_'))
})

// 知识库文档的格式校验（单文件 / 批量共用），.doc 单独提示「另存为」
function docFileFilter(req, file, cb) {
  const ext = path.extname(file.originalname).toLowerCase()
  if (!ALLOWED_EXTS.includes(ext)) {
    // .doc 单独提示「另存为」：用户以为「Word 不能传」，实际只是老格式不认
    const hint = LEGACY_EXTS.includes(ext) ? '；.doc 是 2003 之前的老格式，请用 Word 另存为 .docx 后重试' : ''
    return cb(new Error(`不支持的文件类型：${ext || '未知'}，仅支持 ${ALLOWED_EXTS.join(' / ')}${hint}`))
  }
  cb(null, true)
}

const upload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE }, // 超过上限时 multer 中止写入并抛 LIMIT_FILE_SIZE
  fileFilter: docFileFilter
})

// 批量上传：同一请求收多个文件，单文件仍受 20MB 限制，总数受 MAX_BATCH_FILES 限制。
// 注意 multer 的 fileFilter 对 array 是"整批拒绝"——任何一个文件格式不对，整个请求 400，
// 所以前端要先把格式校验做在前面；后端这里的部分成功语义针对的是解析/入库阶段。
const batchUpload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE, files: MAX_BATCH_FILES },
  fileFilter: docFileFilter
})

// 会话附件额外允许图片：图片不解析文本，直接交给视觉模型
const SESSION_ALLOWED_EXTS = [...ALLOWED_EXTS, ...IMAGE_EXTS]
const sessionUpload = multer({
  storage,
  limits: { fileSize: MAX_FILE_SIZE },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(fixFileName(file.originalname)).toLowerCase()
    if (!SESSION_ALLOWED_EXTS.includes(ext)) {
      return cb(new Error(`不支持的文件类型：${ext || '未知'}，仅支持 ${SESSION_ALLOWED_EXTS.join(' / ')}`))
    }
    cb(null, true)
  }
})

// 图片后缀 -> MIME，供视觉模型识别
const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}

// multer 的错误不会进入路由的 try/catch，这里统一转成 JSON 响应
const uploadSessionFile = (req, res, next) => {
  sessionUpload.single('file')(req, res, (err) => {
    if (!err) return next()
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `文件超过大小限制（${MAX_FILE_SIZE / 1024 / 1024}MB）` })
    }
    return res.status(400).json({ error: err.message })
  })
}

// ========== 上传接口 ==========
// 解析 → 切块 → 覆盖同名旧片段 → 入库，全部在服务端一次完成。
// 为什么不再有 /api/embedding-add：那个端点接收前端传来的 chunks 直接入库，等于绕过了文件解析，
// 任何人都能往知识库写任意文本（语料投毒，且能覆盖同名文档）；切块结果还要在网络上白跑两趟。
// 业务标签白名单：只认这几类，前端传别的值一律丢弃，避免脏值进 metadata 后过滤失效
const DOC_TYPES = ['resume', 'jd', 'policy', 'other']

/**
 * 安静地删掉落盘文件。
 *
 * 两个细节都是踩出来的：
 *   ① 必须同步：异步 unlink 会把「文件还在」的窗口留给紧接着的逻辑；
 *   ② 必须吞掉异常：清理本来就是失败路径上的补偿动作，删不掉只该记日志，
 *      不能因为"删不掉"把原本准确的 400（文件格式不对）变成 500（服务端故障）。
 */
function removeFileQuietly(filePath) {
  if (!filePath) return
  try {
    fs.rmSync(filePath, { force: true })
  } catch (err) {
    console.warn(`清理上传文件失败（不影响本次响应）：${filePath}`, err.message)
  }
}

/**
 * 决定本次入库最终使用的文件名。
 * 同名文档有两种完全不同的含义，必须分开处理：
 *   ① 同一个业务对象重新上传（docType / jobId / candidateId 完全一致）→ 沿用原名，覆盖旧片段，幂等；
 *   ② 不同业务对象的同名文件（两个候选人都叫「简历.md」）→ 加序号另存。
 *      不加序号的话，后面那句 deleteDocument(fileName) 会把前一个人的简历删掉——
 *      这是"上传即覆盖"最危险的副作用，而且在单候选人测试时永远发现不了。
 * 判断依据只能是业务标签，不能靠文件名：文件名是给人看的，业务标签才是身份。
 * @param {string} fileName 原始文件名
 * @param {{docType?: string, jobId?: string, candidateId?: string}} biz
 * @returns {Promise<string>}
 */
async function resolveDocName(fileName, biz) {
  // 只在"自己可见"的文档里找同名：别的用户的同名文件对当前用户必须像不存在一样，
  // 否则 B 传「简历.md」会被 A 的同名文件顶成 -2，自己看着莫名其妙的文件名
  const docs = await getDocuments(biz.userId)
  const sameName = docs.filter(doc => doc.fileName === fileName)
  // 同一业务对象 = 业务标签 + 归属都一致；无主旧文档（userId undefined）与带主的新上传不算同主
  const sameOwner = sameName.some(doc =>
    doc.docType === biz.docType && doc.jobId === biz.jobId && doc.candidateId === biz.candidateId
    && doc.userId === biz.userId
  )
  if (!sameName.length || sameOwner) return fileName

  const ext = path.extname(fileName)
  const base = fileName.slice(0, fileName.length - ext.length)
  let seq = 2
  // 必须循环到没被占用为止：只加一次 -2 的话，第三次上传又撞上 -2，覆盖问题原样复现
  while (docs.some(doc => doc.fileName === `${base}-${seq}${ext}`)) seq++
  return `${base}-${seq}${ext}`
}

/**
 * 单份文档的解析 + 切块 + 入库全流程，单文件接口与批量接口共用。
 * 调用方负责：① 传已落盘的 filePath；② 业务标签的合法性校验；③ 失败时清理 filePath。
 * 返回结构化结果，抛出的错误都是「文件本身不合适」的客户端问题（调用方按 400 处理）。
 *
 * 抽出来的原因：批量上传要和单文件走完全一致的解析/脱敏/切块/同名/删旧插新逻辑，
 * 复制一份代码迟早会在某次改动里漏掉一处，导致两种上传方式结果不一致。
 */
async function ingestOneDocument({ filePath, uploadName, docType, jobId, candidateId, userId }) {
  const ext = path.extname(uploadName).toLowerCase()
  const rawText = await extractFileText(filePath, ext)
  const chunks = splitTextIntoChunks(rawText, 800, 150)
  if (!chunks.length) throw new Error('未能从文件中解析出文本')

  // P2：同一文件所有 chunk 共用一个稳定 id，删除时按它精确匹配，不再依赖「文件名全局唯一」
  const biz = { docType, jobId, candidateId, userId, fileId: randomUUID() }
  // 同名不同候选人时改名，避免 deleteDocument 把别人的简历删掉
  const fileName = await resolveDocName(uploadName, biz)
  const renamed = fileName !== uploadName

  // 先删自己可见的旧片段，再插新的：覆盖上传幂等，且删不动别人的同名文件
  const removed = await deleteDocument(fileName, userId)
  await batchInsertEmbedding(chunks, fileName, biz)

  // 简历入库即登记候选人：listCandidates / updateCandidateStatus 都以这张表为准
  if (docType === 'resume') {
    await upsertCandidate({ candidateId, fileName, jobId, userId })
  }

  return {
    filename: fileName,
    renamed,
    chunkCount: chunks.length,
    removed,
    docType,
    jobId,
    candidateId,
    msg: `成功入库${chunks.length}个文本块${removed ? `，已覆盖旧片段${removed}个` : ''}${renamed ? `，同名文件已另存为「${fileName}」` : ''}`
  }
}

// 从 FormData 普通字段解析并校验业务标签；不合法直接抛错（含中文提示，前端可直接显示）
function parseDocBiz(body) {
  const docType = DOC_TYPES.includes(body?.docType) ? body.docType : undefined
  const jobId = String(body?.jobId || '').trim() || undefined
  const candidateId = String(body?.candidateId || '').trim() || undefined
  if (docType === 'resume' && !candidateId) throw new Error('简历必须带 candidateId（候选人标识）')
  if (docType === 'jd' && !jobId) throw new Error('岗位 JD 必须带 jobId（岗位标识）')
  return { docType, jobId, candidateId }
}

app.post('/api/upload-doc', upload.single('file'), async (req, res) => {
  // 提到 try 外面：校验失败时也要能拿到路径去删文件
  const filePath = req.file?.path
  try {
    if (!req.file) return res.status(400).json({ error: '请上传文件' })

    // multer 会把 FormData 里除文件外的普通字段放进 req.body
    const biz = parseDocBiz(req.body)
    const saved = await ingestOneDocument({
      filePath,
      uploadName: fixFileName(req.file.originalname),
      ...biz,
      userId: req.user.userId
    })

    res.json({ ok: true, ...saved })
    // 入库是写操作，审计要能回答"这份简历是谁什么时候传的"（覆盖上传也算一次）
    recordAudit({
      userId: req.user.userId,
      actor: req.user.username,
      ip: req.ip,
      action: 'doc.upload',
      target: saved.filename,
      detail: { ...biz, chunks: saved.chunkCount, removed: saved.removed, renamed: saved.renamed }
    })
  } catch (err) {
    console.error('文档上传解析失败：', err)
    // 解析阶段抛错（加密文档 / 损坏 docx / 扫描版 PDF）也要清掉已落盘的文件，
    // 否则用户每重试一次，uploads 里就多一份谁都认不出来的孤儿文件。
    removeFileQuietly(filePath)
    // 这类失败都是「文件本身不合适」，属于客户端问题：400 而不是 500
    res.status(400).json({ error: err.message })
  }
})

/**
 * 批量上传：一次请求收多个文件（最多 MAX_BATCH_FILES 个），逐份独立处理。
 *
 * 设计要点（部分成功语义）：
 *   ① 单个文件解析/入库失败只记进该文件的 results 项，不影响其他文件——传 10 篇里有 1 篇
 *      是加密 docx，其余 9 篇仍要正常入库，不能整批回滚。
 *   ② 失败文件的落盘原件立刻清掉，不留孤儿；成功的保留（与单文件接口一致）。
 *   ③ multer 的 fileFilter 是"整批拒绝"——任何一个文件格式不对，整个请求在中间件层 400，
 *      那些已经落盘的文件不会进路由 try/catch，所以这里用包装中间件兜底清理 req.files。
 *   ④ 解析/embedding 是重活，串行 await 而非 Promise.all：一次批量可能十几篇、每篇几十块，
 *      并发会把 embedding worker 池和向量库的串行写队列同时打满，反而更慢还可能踩 SQLite 锁。
 */
const uploadDocsFiles = (req, res, next) => {
  batchUpload.array('files', MAX_BATCH_FILES)(req, res, (err) => {
    if (!err) return next()
    // 整批被拒时 req.files 里可能已有部分落盘文件，必须清掉
    for (const f of req.files || []) removeFileQuietly(f.path)
    if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `有文件超过大小限制（${MAX_FILE_SIZE / 1024 / 1024}MB）` })
    }
    if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') {
      return res.status(400).json({ error: `单次最多上传 ${MAX_BATCH_FILES} 个文件` })
    }
    return res.status(400).json({ error: err.message })
  })
}

app.post('/api/upload-docs', uploadDocsFiles, async (req, res) => {
  const files = req.files || []
  if (!files.length) return res.status(400).json({ error: '请上传文件' })

  let biz
  try {
    biz = parseDocBiz(req.body) // 业务标签对所有文件一致，校验一次即可
  } catch (err) {
    for (const f of files) removeFileQuietly(f.path)
    return res.status(400).json({ error: err.message })
  }

  const results = []
  for (const file of files) {
    const uploadName = fixFileName(file.originalname)
    try {
      const saved = await ingestOneDocument({ filePath: file.path, uploadName, ...biz, userId: req.user.userId })
      results.push({ ok: true, originalName: uploadName, ...saved })
      recordAudit({
        userId: req.user.userId,
        actor: req.user.username,
        ip: req.ip,
        action: 'doc.upload',
        target: saved.filename,
        detail: { ...biz, chunks: saved.chunkCount, removed: saved.removed, renamed: saved.renamed, batch: true }
      })
    } catch (err) {
      console.error(`[batch upload] 「${uploadName}」入库失败：`, err.message)
      removeFileQuietly(file.path)
      results.push({ ok: false, originalName: uploadName, error: err.message })
    }
  }

  const succeeded = results.filter(r => r.ok).length
  res.json({
    ok: true,
    total: results.length,
    succeeded,
    failed: results.length - succeeded,
    results
  })
})

// 文档列表：按文件名聚合，前端左侧文档栏使用。只列当前用户可见的
app.get('/api/documents', async (req, res) => {
  try {
    const data = await getDocuments(req.user.userId)
    res.json({ ok: true, data })
  } catch (err) {
    console.error('获取文档列表失败', err)
    res.status(500).json({ error: err.message })
  }
})
// 删除文档：按文件名删掉向量库中对应的全部片段。只删得动自己可见的，
// 删到 0 说明文件不存在或不属于你——不能把"别人有这个文件"泄露成删除成功
app.post('/api/documents/delete', async (req, res) => {
  try {
    // P2：前端从 /api/documents 拿到 fileId 后原样回传；老前端/老文档仍按 fileName 删
    const { fileName, fileId } = req.body || {}
    const key = fileId || fileName
    if (!key) return res.status(400).json({ error: '缺少 fileId 或 fileName' })
    const removed = fileId
      ? await deleteDocumentByFileId(fileId, req.user.userId)
      : await deleteDocument(fileName, req.user.userId)
    // 删除失败（别人的文件 / 不存在）同样记一条：越权尝试是最该留痕的动作
    recordAudit({
      userId: req.user.userId,
      actor: req.user.username,
      ip: req.ip,
      action: 'doc.delete',
      target: String(key),
      detail: { ok: removed > 0, removedChunks: removed, by: fileId ? 'fileId' : 'fileName' }
    })
    if (!removed) return res.status(404).json({ error: '文档不存在或无权删除' })
    res.json({ ok: true, ...(fileId ? { fileId } : { fileName }), removed })
  } catch (err) {
    console.error('删除文档失败', err)
    res.status(500).json({ error: err.message })
  }
})
// 引用定位：取被引片段在原文中的前后邻域，供前端弹窗展示上下文
// 两个来源分开查：知识库走向量库（可见性过滤），附件走内存会话（归属校验）
app.post('/api/documents/context', async (req, res) => {
  try {
    const { fileName, chunkIndex, fileId, sessionId } = req.body || {}
    const windowSize = 1 // 前后各 1 段够核实语义；再大会让弹窗长得像全文
    if (fileId) {
      // 附件路径：必须校验会话归属，B 用户不能借 sessionId 读 A 的附件内容
      if (!sessionId || !claimSession(sessionId, req.user.userId)) {
        return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
      }
      const chunks = getSessionFileContext(sessionId, fileId, chunkIndex, windowSize)
      if (!chunks) return res.status(404).json({ error: '附件不存在或片段已失效' })
      return res.json({ ok: true, fileName, chunks })
    }
    if (!fileName || !Number.isInteger(chunkIndex)) {
      return res.status(400).json({ error: '缺少 fileName 或 chunkIndex' })
    }
    const chunks = await getDocumentContext(fileName, chunkIndex, windowSize, req.user.userId)
    // 空数组 = 序号在库里不存在（文档重传后片段数变了），明确告诉前端"无法定位"
    res.json({ ok: true, fileName, chunks })
  } catch (err) {
    console.error('引用定位失败', err)
    res.status(500).json({ error: err.message })
  }
})
// ============ API Key 管理 ============
// 三个接口都要求 authType === 'session'（浏览器本人操作）：
// 不允许"用一把 key 去签发/吊销另一把 key"——凭证自举意味着泄露一把 key
// 攻击者就能抹掉痕迹再签发新 key，等于吊销机制完全失效。

// 签发：响应里的 key 是完整明文，只此一次。前端要提示用户立刻保存。
app.post('/api/keys', requireAuth, (req, res) => {
  if (req.user.authType !== 'session') {
    return res.status(403).json({ error: 'API Key 不能用于管理其他 Key，请在网页登录后操作' })
  }
  try {
    const { key, record } = createApiKey(req.user.userId, req.body?.name)
    recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'apikey.create', target: record.keyPrefix, ip: req.ip })
    res.json({ ok: true, key, record })
  } catch (err) {
    console.error('签发 API Key 失败', err)
    res.status(500).json({ error: err.message })
  }
})

// 列表：脱敏展示（前缀 + 用没用过 + 有没有吊销），永远不含明文和哈希
app.get('/api/keys', requireAuth, (req, res) => {
  if (req.user.authType !== 'session') {
    return res.status(403).json({ error: 'API Key 不能用于管理其他 Key，请在网页登录后操作' })
  }
  res.json({ ok: true, data: listApiKeys(req.user.userId) })
})

// 吊销：立即失效（authenticateApiKey 看到 revoked_at 直接拒），无法恢复，只能重新签发
app.post('/api/keys/:id/revoke', requireAuth, (req, res) => {
  if (req.user.authType !== 'session') {
    return res.status(403).json({ error: 'API Key 不能用于管理其他 Key，请在网页登录后操作' })
  }
  try {
    const ok = revokeApiKey(req.user.userId, req.params.id)
    if (!ok) return res.status(404).json({ error: 'Key 不存在或已吊销' })
    recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'apikey.revoke', target: req.params.id, ip: req.ip })
    res.json({ ok: true })
  } catch (err) {
    console.error('吊销 API Key 失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ============ OpenAI 兼容端点 ============
// ===== 为什么做这个 =====
// 生态里一大半现成工具（curl / openai SDK / 各类客户端 / LangChain）都只会说 OpenAI 协议。
// 暴露 /v1/chat/completions 后，这些工具把 baseURL 指向本服务 + 填上签发的 API Key 就能直接用，
// 不需要为每个客户端写一遍 AG-UI 适配。AG-UI 端点服务"自家的前端"，这个端点服务"别人家的程序"。

/**
 * OpenAI 消息 → AI SDK 消息。
 * OpenAI 的 content 可以是字符串，也可以是 [{type:'text',text}] 数组（视觉/多段），
 * 这里只保留文本语义拼成字符串——兼容端点是给纯文本程序用的，图片走 /agui 上传链路。
 * tool / tool_calls 两种消息做最小兼容：tool 结果转成我们的 {role:'tool', toolCallId} 形态，
 * 悬空结果（前面没有对应 assistant.tool_calls）会被 trimMessages 清掉，不会 400。
 *
 * 返回 { messages, systemText } 两份：AI SDK 禁止 messages 里出现 system 角色
 * （"Use the instructions option instead"），system 消息必须单独抽出来走 instructions，
 * 不能留在 messages 里一起传——否则 streamText 直接 InvalidPromptError。
 */
function openAiToChatMessages(list) {
  // 非数组直接给空：让后续流程按"没有历史"处理，而不是在这里抛异常把请求打成 500
  if (!Array.isArray(list)) return { messages: [], systemText: '' }
  const out = []
  const systemParts = [] // 收集所有 system 消息的正文，最后 join 成一份系统提示
  for (const m of list) {
    let content = m?.content
    // 数组形态：只取 text part 拼接；非 text part（image_url 等）显式丢弃并注释，避免静默变成 [object Object]
    if (Array.isArray(content)) {
      content = content
        .map(part => (typeof part === 'string' ? part : (part?.type === 'text' ? part.text : '')))
        .join('')
    }
    content = String(content ?? '')
    if (m?.role === 'system') {
      // system 不进 messages，攒起来给 prepareChatStream 的 systemPrompt 参数
      if (content) systemParts.push(content)
    } else if (m?.role === 'user' || m?.role === 'assistant') {
      out.push({ role: m.role, content })
    } else if (m?.role === 'tool') {
      // OpenAI 的 tool 结果带 tool_call_id（下划线），我们的是 toolCallId（驼峰）
      out.push({ role: 'tool', content, toolCallId: m.tool_call_id })
    }
    // 其他未知 role（function 等历史遗留）直接忽略：宽容输入，拒绝的代价是整个请求 400
  }
  // 多条 system 按顺序拼成一份，中间空行分隔，语义等同 OpenAI 的多条 system 叠加
  return { messages: out, systemText: systemParts.join('\n\n') }
}

app.post('/v1/chat/completions', requireAuth, compatRateLimit, async (req, res) => {
  // ===== 1. 请求解析与校验：尽早失败、失败就说清原因 =====
  const { messages, systemText } = openAiToChatMessages(req.body?.messages)
  if (!messages.length) {
    return res.status(400).json({ error: { message: 'messages 不能为空', type: 'invalid_request_error' } })
  }
  // ===== 每日配额检查（P0）：OpenAI 兼容端点同样受配额约束 =====
  // 错误格式用 OpenAI 风格（type: quota_exceeded），客户端 SDK 能直接解析出 error.message
  const quota = checkQuota(req.user.userId)
  if (!quota.allowed) {
    console.warn('[quota] /v1 拒绝：今日配额已用尽 userId=%s used=%d limit=%d', req.user.userId, quota.used, quota.limit)
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'quota.exceeded',
      target: '/v1/chat/completions', detail: { used: quota.used, limit: quota.limit }
    })
    return res.status(429).json({
      error: {
        message: `今日 Token 配额已用尽（已用 ${quota.used} / 上限 ${quota.limit}）`,
        type: 'quota_exceeded',
        code: 'daily_token_quota_exceeded'
      }
    })
  }

  // ===== 租户级配额（套餐层）：对外端点同样受租户总额约束 =====
  const tQuota = checkTenantQuota()
  if (!tQuota.allowed) {
    console.warn('[quota] /v1 租户拒绝：tenant=%s used=%d limit=%d', req.tenantId, tQuota.used, tQuota.limit)
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'tenant.quota.exceeded',
      target: '/v1/chat/completions', detail: { tenantId: req.tenantId, used: tQuota.used, limit: tQuota.limit }
    })
    return res.status(429).json({
      error: {
        message: `本租户今日 Token 配额已用尽（已用 ${tQuota.used} / 上限 ${tQuota.limit}）`,
        type: 'quota_exceeded',
        code: 'tenant_daily_token_quota_exceeded'
      }
    })
  }
  // model 字段：OpenAI 客户端必传，但传的多半是 gpt-4o 这种我们并没有的名字。
  // 策略是"认识就用、不认识就回落默认"，绝不报错——报错会直接破坏兼容端点的初衷
  // （客户端改个 base_url 就跑不起来）。响应里的 model 始终回真实模型名，便于排查。
  const requestedModel = isKnownModel(req.body?.model) ? req.body.model : undefined
  // 兼容端点同样受租户模型白名单约束。与 /agui 的差异：这里按 OpenAI 习惯返回
  // model 类错误体（客户端 SDK 按字段解析），语义仍是 400 拒绝而不是静默回落——
  // 套餐没开的模型"悄悄换成别的"会让客户账单和预期对不上。
  const tenantAllowed = tenantAllowedModels()
  if (requestedModel && tenantAllowed.length && !tenantAllowed.includes(requestedModel)) {
    return res.status(400).json({
      error: {
        message: `当前套餐未开通模型：${requestedModel}`,
        type: 'invalid_request_error',
        code: 'model_not_allowed'
      }
    })
  }
  // 深度思考：OpenAI 协议没有对应字段，支持两种扩展写法，都取不到就用服务端默认：
  //   x_thinking: true/false          —— 本项目自己的约定，最明确
  //   reasoning_effort: 'none'|'minimal' → 关；low/medium/high → 开（对齐 OpenAI 的语义习惯）
  const effort = typeof req.body?.reasoning_effort === 'string' ? req.body.reasoning_effort.toLowerCase() : ''
  const thinking = typeof req.body?.x_thinking === 'boolean'
    ? req.body.x_thinking
    : (effort ? !['none', 'minimal'].includes(effort) : undefined)
  const stream = req.body?.stream === true
  // 会话 id：OpenAI 协议没有这个概念，这里从扩展字段拿（curl 传 "x-session-id"）。
  // 不传也能跑——附件/工具里用到会话的功能降级为不可用，纯问答完全正常。
  const sessionId = typeof req.body?.x_session_id === 'string' ? req.body.x_session_id.slice(0, 64) : ''
  const chatId = 'chatcmpl-' + randomUUID() // OpenAI 风格的响应 id，流式所有 chunk 共用
  const runId = 'compat-' + randomUUID()    // 用量记账用的 runId，和 /agui 的 run 空间区分开
  const userId = req.user.userId

  // ===== 2. 组装工具集：只给服务端只读工具 =====
  // 刻意不含审批工具（createApprovalTools）：审批交互依赖 AG-UI 的 interrupt/前端确认卡片，
  // OpenAI 客户端没有这套 UI，模型一旦触发就会挂起。写操作走 /agui，兼容端点保持"能查询、不写库"。
  const tools = createTools(sessionId, userId)
  // MCP 工具同样挂到兼容端点：外部客户端（OpenAI SDK）也能用上项目接的工具，
  // 这也是"兼容端点不是阉割版"的体现。初始化失败不影响本端点。
  // skipApproval：需审批的 MCP 工具在这里不挂——OpenAI 客户端没有 interrupt 协议，
  // 模型发出一个没人执行的调用后会直接停住，用户看到的就是"回答到一半没了"。
  await initMcp()
  Object.assign(tools, getMcpTools({
    userId,
    threadId: runId,
    recordAudit: audit => recordAudit({ userId, ip: req.ip, ...audit }),
    skipApproval: true
  }))
  const abortController = new AbortController()
  // 客户端中途断开要立刻停模型调用：否则 token 一直在烧，钱一直花。
  // 坑：不能挂 req.on('close')——Node 16+ 的 IncomingMessage 'close' 在请求体读完
  // 就触发（不是连接断开），会把刚发起的调用秒 abort。正确做法是挂 res 并区分
  // "正常结束"（writableEnded=true）与"客户端提前断开"（=false 才 abort）。
  res.on('close', () => {
    if (!res.writableEnded) abortController.abort()
  })

  // 看门狗清理函数要跨 try/catch/finally 可见，提到外层声明
  let cleanupWatchdog = null
  try {
    // 记忆上下文：核心记忆全量 + 一般记忆按当前问题向量检索（与 /agui 同一套逻辑）
    const memoryContext = await buildMemoryContext(userId, '', messages)
    const prepared = prepareChatStream({
      messages,
      systemPrompt: systemText || undefined, // OpenAI 的 system 消息 → AI SDK 的 instructions
      sessionId,
      userId, // API Key 绑定了 userId：记忆注入与 remember 工具同样生效
      memoryContext, // 预构建的记忆上下文（不传则回落全量注入）
      model: requestedModel, // 认识的 model 才用，不认识的已在上方被丢弃
      thinking, // x_thinking / reasoning_effort 推导出的开关
      tools,
      abortSignal: abortController.signal,
      logTag: 'openai'
    })
    const { result, meta } = prepared
    cleanupWatchdog = prepared.cleanupWatchdog

    // ===== 3a. 流式：按 OpenAI chunk 格式逐段下发 =====
    if (stream) {
      // SSE 三件套头；express.json 不影响响应，这里手工写 SSE 帧
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
      res.setHeader('Cache-Control', 'no-cache') // 代理别缓存流
      res.setHeader('Connection', 'keep-alive')
      res.flushHeaders()
      // OpenAI 流式协议：role 先声明（第一个 chunk，delta.content 为空），之后每个 chunk 带一段正文
      const writeChunk = (delta, finishReason = null) => {
        res.write(`data: ${JSON.stringify({
          id: chatId,
          object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000),
          model: meta.modelId,
          choices: [{ index: 0, delta, finish_reason: finishReason }]
        })}\n\n`)
      }
      writeChunk({ role: 'assistant' }) // 开头先发角色声明
      for await (const delta of result.textStream) {
        if (delta) writeChunk({ content: delta }) // 空串也发会浪费一帧，跳过
      }
      // 用量 chunk（可选，OpenAI 以 stream_options.include_usage 控制请求时才要求）：
      // 无条件多发一帧不违反协议（客户端不读就忽略），但能让支持方直接拿到真实 token 数
      const usage = await result.usage
      if (usage) {
        res.write(`data: ${JSON.stringify({
          id: chatId, object: 'chat.completion.chunk',
          created: Math.floor(Date.now() / 1000), model: meta.modelId,
          choices: [], // usage chunk 按 OpenAI 规范 choices 为空数组
          usage: {
            prompt_tokens: Number(usage.inputTokens) || 0,
            completion_tokens: Number(usage.outputTokens) || 0,
            total_tokens: Number(usage.totalTokens) || 0
          }
        })}\n\n`)
      }
      writeChunk({}, 'stop') // 结尾 chunk：finish_reason 标 stop，客户端才知道生成完了
      res.write('data: [DONE]\n\n') // OpenAI 流式的固定结束帧
      res.end()
    } else {
      // ===== 3b. 非流式：等全量生成完，一次给齐 =====
      const text = await result.text // text 是 Promise，resolve 即全部生成完毕
      const usage = await result.usage
      res.json({
        id: chatId,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: meta.modelId,
        choices: [{
          index: 0,
          message: { role: 'assistant', content: text },
          finish_reason: 'stop'
        }],
        usage: {
          prompt_tokens: Number(usage?.inputTokens) || 0,
          completion_tokens: Number(usage?.outputTokens) || 0,
          total_tokens: Number(usage?.totalTokens) || 0
        }
      })
    }

    // ===== 4. 用量记账：与非流式/流式无关，生成结束都要记（失败只打日志，不影响响应） =====
    const usage = await result.usage.catch(() => null) // 客户端断开时 usage 会 reject，别让它炸到 500
    saveUsage({
      threadId: sessionId || `compat-${userId}`, // 没传会话 id 就记到"兼容端点匿名"桶里，按人聚合仍然准确
      runId,
      userId,
      model: meta.modelId,
      usage,
      steps: await result.steps.then(s => s.length).catch(() => 1)
    })
    // 自动事实抽取：与 /agui 一致，fire-and-forget。
    // /v1 没有自己的会话历史，用本次请求 messages + 最终回答拼一个临时数组。
    if (!res.destroyed && Array.isArray(messages) && messages.length) {
      const replyText = await result.text.catch(() => '')
      if (replyText) {
        scheduleAutoExtract(userId, [...messages, { role: 'assistant', content: replyText }])
      }
    }
  } catch (err) {
    console.error('[openai] 生成失败', err)
    // 已经开始流式后才发现错误没法改状态码，只能按 OpenAI 惯例在流里发一帧错误再收尾
    if (res.headersSent) {
      res.write(`data: ${JSON.stringify({ error: { message: err.message, type: 'server_error' } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    } else {
      res.status(500).json({ error: { message: err.message, type: 'server_error' } })
    }
  } finally {
    // 清理空闲看门狗计时器：正常/超时/报错/客户端断开都要清，避免请求间累积 timer
    if (typeof cleanupWatchdog === 'function') cleanupWatchdog()
  }
})

// ============ Webhook 管理 ============
// 与 API Key 同一原则：管理操作只许 session 凭证（浏览器本人），
// 否则泄露的 key 能改通知地址把事件导走，等于给攻击者开了一条数据外带通道。

// 注册：secret 只在这一次响应里出现，接收方要拿它校验请求签名
app.post('/api/webhooks', requireAuth, (req, res) => {
  if (req.user.authType !== 'session') {
    return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
  }
  try {
    const record = addWebhook(req.user.userId, req.body?.url, req.body?.events)
    recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'webhook.create', target: record.url, ip: req.ip })
    res.json({ ok: true, ...record }) // id/url/events/secret
  } catch (err) {
    // assertSafeUrl 抛的都是给用户看的文案，400 而不是 500
    res.status(400).json({ error: err.message })
  }
})

// 列表：不含 secret（接收方自己持有），只看地址、订阅事件、状态
app.get('/api/webhooks', requireAuth, (req, res) => {
  if (req.user.authType !== 'session') {
    return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
  }
  res.json({ ok: true, data: listWebhooks(req.user.userId), events: WEBHOOK_EVENTS })
})

// 删除
app.post('/api/webhooks/:id/delete', requireAuth, (req, res) => {
  if (req.user.authType !== 'session') {
    return res.status(403).json({ error: 'API Key 不能管理 Webhook，请在网页登录后操作' })
  }
  try {
    const ok = deleteWebhook(req.user.userId, req.params.id)
    if (!ok) return res.status(404).json({ error: 'Webhook 不存在' })
    recordAudit({ userId: req.user.userId, actor: req.user.username, action: 'webhook.delete', target: req.params.id, ip: req.ip })
    res.json({ ok: true })
  } catch (err) {
    res.status(500).json({ error: err.message })
  }
})

// 审计查询：只返回自己的记录（管理员全局视图要等有了角色体系再做）
app.get('/api/audit', (req, res) => {
  try {
    const data = listAudit(req.user.userId, req.user.username, req.query.limit)
    res.json({ ok: true, data })
  } catch (err) {
    console.error('读取审计失败', err)
    res.status(500).json({ error: err.message })
  }
})
// 可选模型列表：前端下拉的唯一数据源。
// 由服务端下发而不是前端硬编码，是为了"加/换模型只改 .env + models.js，前端零改动"；
// 顺带让前端拿到 reasoning / vision 两个能力位，自己做"深度思考"开关与图片联动。
app.get('/api/models', (req, res) => {
  try {
    // 租户白名单过滤：套餐只开放部分模型时，前端下拉直接看不到没开的选项——
    // 但白名单的强制校验在 /agui、/v1 入口（不信任前端），这里只是"少显示"。
    const allowed = tenantAllowedModels()
    const data = allowed.length ? listModels().filter(m => allowed.includes(m.id)) : listModels()
    // 全被过滤光（白名单配错，比如只写了已下线的模型名）时兜底回全量，
    // 否则租户用户连一个模型都选不了，问题会表现为"发消息报错"很难排查
    res.json({ ok: true, default: DEFAULT_MODEL, data: data.length ? data : listModels() })
  } catch (err) {
    console.error('读取模型列表失败', err)
    res.status(500).json({ error: err.message })
  }
})

// MCP 连接状态：运维/排查用。返回工具清单但不返回 command/args/headers——
// 那些字段里常带 token，接口是给"任何登录用户"看的，不能顺带泄漏密钥
app.get('/api/mcp', async (req, res) => {
  try {
    await initMcp()
    res.json({ ok: true, data: listMcpServers() })
  } catch (err) {
    console.error('读取 MCP 状态失败', err)
    res.status(500).json({ error: err.message })
  }
})

// 模型用量：只返回自己的。明细 + 汇总 + 配额进度一次给齐，前端用量页签直接渲染
app.get('/api/usage', (req, res) => {
  try {
    res.json({
      ok: true,
      detail: listUsage(req.user.userId, req.query.limit),
      summary: sumUsage(req.user.userId),
      quota: quotaSummary(req.user.userId), // 今日已用/上限/剩余：前端画进度条用
      // 租户级配额（套餐层）：整租户共享的每日总额与当前用量。
      // limit=0 表示不限额（remaining 序列化成 null，JSON 里 Infinity 会变 null，
      // 这里显式归一让前端拿到确定语义：null = 不限）。
      tenantQuota: (() => {
        const t = checkTenantQuota()
        return { used: t.used, limit: t.limit, remaining: t.limit > 0 ? t.remaining : null }
      })()
    })
  } catch (err) {
    console.error('读取用量失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ============ 管理员接口（RBAC）============
// 三个接口覆盖 admin 最核心的三种"俯视"需求：有哪些人、全体审计、全体成本。
// 都要求 authType === 'session'：管理动作必须可追溯到"浏览器里的那个人"，
// API Key 即使是 admin 签发的也不给管理权限——key 泄露的爆炸半径由此封顶。

// ===== 租户管理（多租户阶段 2a）=====
// 三层闸门：requireAuth（已登录）→ requireAdmin（平台管理员）→ requireDefaultTenant（默认租户上下文）。
// 再加 authType='session' 与现有 admin 接口一致：管理动作必须是浏览器里的人，API Key 不给权限。
app.use('/api/admin/tenants', requireAuth, requireAdmin, requireDefaultTenant, (req, res, next) => {
  if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
  next()
}, tenantAdminRouter)

// 用户列表：含每人用量汇总（JOIN 一次拿齐，前端管理页一屏看完）
app.get('/api/admin/users', requireAuth, requireAdmin, (req, res) => {
  if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
  try {
    // LEFT JOIN：没用过模型的人也要出现在列表里（内连接会把他们藏掉）
    const rows = db.prepare(`
      SELECT u.id, u.username, u.role, u.created_at AS createdAt, u.quota_daily AS quotaDaily,
             u.disabled AS disabled, -- P2：前端「停用/启用」按钮的状态来源（db.js 第 4 次迁移追加的列）
             COUNT(mu.run_id) AS runs,
             COALESCE(SUM(mu.total_tokens), 0) AS totalTokens
      FROM users u
      LEFT JOIN model_usage mu ON mu.user_id = u.id
      GROUP BY u.id
      ORDER BY u.created_at ASC
    `).all()
    res.json({ ok: true, data: rows })
  } catch (err) {
    console.error('读取用户列表失败', err)
    res.status(500).json({ error: err.message })
  }
})

// 设置用户每日 Token 配额（P0 配额的管理入口）。
// body: { quotaDaily: number | null } —— 数字 = 覆盖全局默认；null = 恢复跟全局走。
// 只许 session：admin 的 API key 管不了配额（key 泄露不能变成"改别人限额"的钥匙）。
app.patch('/api/admin/users/:id/quota', requireAuth, requireAdmin, (req, res) => {
  if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
  try {
    const { quotaDaily } = req.body || {}
    if (quotaDaily !== null && quotaDaily !== undefined && (!Number.isFinite(Number(quotaDaily)) || Number(quotaDaily) < 0)) {
      return res.status(400).json({ error: 'quotaDaily 必须是非负数字或 null（null = 跟全局默认）' })
    }
    const ok = setUserQuota(req.params.id, quotaDaily)
    if (!ok) return res.status(404).json({ error: '用户不存在' })
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'admin.set_quota',
      target: req.params.id, detail: { quotaDaily: quotaDaily ?? null }
    })
    res.json({ ok: true, quotaDaily: quotaDaily ?? null })
  } catch (err) {
    console.error('设置配额失败', err)
    res.status(400).json({ error: err.message })
  }
})

// 全局审计：admin 看所有人的记录（对比 /api/audit 只看自己）。
// 不复用 listAudit：它的 WHERE 是 user_id = ?（传 null 恒假）+ actor 匹配，
// 语义就是"查某个人"，硬塞 null 会静默返回空列表——宁可这里写一条明确的 SQL。
app.get('/api/admin/audit', requireAuth, requireAdmin, (req, res) => {
  if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
  try {
    const n = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200)
    const data = db.prepare(`
      SELECT id, user_id AS userId, actor, action, target, detail, ip, created_at AS createdAt
      FROM audit_log ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(n)
    res.json({ ok: true, data })
  } catch (err) {
    console.error('读取全局审计失败', err)
    res.status(500).json({ error: err.message })
  }
})

// 全局用量汇总：全体 token 消耗 + 按模型拆分（成本视角从"人"切到"账"）
app.get('/api/admin/usage', requireAuth, requireAdmin, (req, res) => {
  if (req.user.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })
  try {
    const totals = db.prepare(`
      SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens), 0) AS inputTokens,
             COALESCE(SUM(output_tokens), 0) AS outputTokens,
             COALESCE(SUM(total_tokens), 0) AS totalTokens
      FROM model_usage
    `).get()
    const byModel = db.prepare(`
      SELECT model, COUNT(*) AS runs,
             COALESCE(SUM(input_tokens), 0) AS inputTokens,
             COALESCE(SUM(output_tokens), 0) AS outputTokens
      FROM model_usage GROUP BY model ORDER BY SUM(total_tokens) DESC
    `).all()
    res.json({ ok: true, totals, byModel })
  } catch (err) {
    console.error('读取全局用量失败', err)
    res.status(500).json({ error: err.message })
  }
})

// 候选人列表：前端候选人表格的数据源
// 与 listCandidates 工具读的是同一份数据，但两个出口的用途不同——
//   工具 → 拼成一段文案给模型读；这里 → 结构化字段给表格渲染和筛选
app.get('/api/candidates', async (req, res) => {
  try {
    // 两路都圈定在当前用户的可见范围：自己的 + 鉴权前的无主旧数据
    const [resumes, records] = await Promise.all([
      getCandidates(req.user.userId),
      listCandidateRecords({ userId: req.user.userId })
    ])
    const byId = new Map(records.map(item => [item.candidateId, item]))
    let data = resumes.map(resume => {
      const record = byId.get(resume.key)
      return {
        candidateId: resume.key,
        name: record?.name || String(resume.fileName || resume.key).replace(/\.[^.]+$/, ''),
        jobId: record?.jobId || resume.jobId || '',
        status: record?.status || '待登记',
        lastScore: record?.lastScore ?? null,
        lastVerdict: record?.lastVerdict || '',
        fileName: resume.fileName,
        chunkCount: resume.chunkCount,
        updatedAt: record?.updatedAt || resume.createdAt
      }
    })
    // 筛选放服务端：前端拿到全量再 filter 也能做，但将来接分页时接口形状就得改
    const { jobId, status } = req.query
    if (jobId) data = data.filter(item => item.jobId === jobId)
    if (status) data = data.filter(item => item.status === status)
    res.json({ ok: true, data, statuses: CANDIDATE_STATUS })
  } catch (err) {
    console.error('获取候选人列表失败', err)
    res.status(500).json({ error: err.message })
  }
})
// 岗位列表：JD 的 jobId 只有服务端知道，前端做下拉框要它
app.get('/api/jobs', async (req, res) => {
  try {
    const jobs = await getJobs(req.user.userId)
    res.json({ ok: true, data: jobs.map(job => ({ jobId: job.key, fileName: job.fileName, chunkCount: job.chunkCount })) })
  } catch (err) {
    console.error('获取岗位列表失败', err)
    res.status(500).json({ error: err.message })
  }
})
// ========== 会话级临时附件：只服务本次对话，不写入知识库 ==========
// 文档：解析文本并生成向量；图片：保存 base64，随消息交给视觉模型
app.post('/api/session-files/upload', uploadSessionFile, async (req, res) => {
  try {
    const { sessionId } = req.body
    if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' })
    if (!req.file) return res.status(400).json({ error: '请上传文件' })
    // 会话归属绑定：第一次上传的人拥有这个会话，其他人（包括改了前端代码的）传不进去
    if (!claimSession(sessionId, req.user.userId)) {
      return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
    }

    const fileName = fixFileName(req.file.originalname)
    const ext = path.extname(fileName).toLowerCase()

    // 图片不解析文本、不向量化：读成 base64 存入会话，聊天时拼到 user 消息里
    if (IMAGE_EXTS.includes(ext)) {
      const buffer = await fs.promises.readFile(req.file.path)
      const mime = IMAGE_MIME[ext] || 'image/png'
      // 先生成 id：磁盘、内存会话、前端 URL 三处必须用同一个 id，否则刷新后对不上
      const fileId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const saved = saveImage({ fileId, userId: req.user.userId, fileName, mime, buffer })
      const file = addSessionImage(sessionId, {
        fileId,
        fileName,
        mimeType: mime,
        buffer,
        size: req.file.size,
        url: saved.url
      })
      return res.json({ ok: true, file: { ...file, kind: 'image', url: saved.url } })
    }

    const rawText = await extractFileText(req.file.path, ext)
    // 第三个参数传 req.user.userId（而不是 body 里的任何字段）：附件归属要跟鉴权结果走，
    // 落盘后合规「删除用户全部数据」才能按人清干净。session-files-store 会把它写进
    // session_files.user_id，重启后按 sessionId 回填时不影响任何对外返回结构。
    const file = await addSessionFile(sessionId, {
      fileName,
      text: rawText,
      size: req.file.size
    }, req.user.userId)
    res.json({ ok: true, file: { ...file, kind: 'doc' } })
  } catch (err) {
    console.error('会话附件处理失败：', err)
    res.status(500).json({ error: err.message })
  } finally {
    // 删除 multer 的临时上传原件：解析出的文本块与向量已由 session-files-store 落到
    // uploads/session-files/<fileId>.json，图片本体已由 image-store 落到 data/images，
    // 这份临时文件不再有用（改造前它是唯一副本，删掉就等于把内存之外的数据全清了）。
    if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => { })
  }
})
// 删除会话中的一个附件
app.post('/api/session-files/delete', (req, res) => {
  try {
    const { sessionId, fileId } = req.body || {}
    if (!sessionId || !fileId) return res.status(400).json({ error: '缺少 sessionId 或 fileId' })
    if (!claimSession(sessionId, req.user.userId)) {
      return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
    }
    const removed = deleteSessionFile(sessionId, fileId)
    res.json({ ok: true, removed })
  } catch (err) {
    console.error('删除会话附件失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ========== 会话历史（落库的读出口） ==========
// 写入在 /agui 的 finally 里自动完成，这两个端点只读：
//   列表 → 会话恢复页/历史侧栏；消息快照 → 选中某个会话后还原整段对话。
// 历史的运行时口径不变：对话仍以客户端带来的 messages 为准，这里只是兜底副本。
app.get('/api/threads', (req, res) => {
  res.json({ ok: true, data: listThreads(req.user.userId) })
})
app.get('/api/threads/:threadId/messages', (req, res) => {
  const result = getThreadMessages(req.params.threadId, req.user.userId)
  // 404 同时覆盖"不存在"和"存在但不属于你"：不区分才能不泄露会话 id 的存在性
  if (!result) return res.status(404).json({ error: '会话不存在或无权访问' })
  // 未闭环的审批中断一并返回：前端据此重建确认卡片（见 findPendingInterrupts）
  res.json({ ok: true, ...result, pendingInterrupts: findPendingInterrupts(result.messages) })
})

// 清空知识库不走 HTTP：原 /api/vector-clear 没有鉴权，部署到公网后一次 POST 就能清库。
// 需要重建时用 npm run eval:ingest（会先删同名文档再入库），彻底清空直接删 vector-index/ 目录。

// P1 运维告警：必须在下面这个统一错误出口【之前】。那个出口会 res.json() 终结响应、
// 不再 next(err)，挂在它之后错误就传不到 noteError，阈值永远攒不起来。
attachOpsAlert(app)

// 统一错误出口：multer 的 fileFilter / limits 错误是在中间件层 next(err) 抛的，
// 不经过路由里的 try/catch。没有这个中间件时，传一个 .doc 会拿到 Express 默认的
// HTML 500 页，前端只能显示「Internal Server Error」——用户根本不知道是格式问题。
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err) // 流式响应已经开始，不能再改状态码
  if (err instanceof multer.MulterError) {
    // 体积超限单独给 413，前端能据此提示「压缩或拆分后再传」
    const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400
    const message = err.code === 'LIMIT_FILE_SIZE' ? `文件超过大小限制（${MAX_FILE_SIZE / 1024 / 1024}MB）` : err.message
    return res.status(status).json({ error: message })
  }
  // 文件类型不合法同样属于「用户的请求有问题」，返回 400 而不是 500
  const status = /不支持的文件类型/.test(err.message || '') ? 400 : 500
  if (status === 500) console.error('未捕获的服务端错误：', err)
  // P1：把请求 id 一起回给前端，报错时用户截个图就能定位到服务端那条日志
  res.status(status).json({ error: err.message || '服务端错误', requestId: getRequestId() })
})

const server = app.listen(PORT, () => { // 启动 HTTP 服务并监听端口
  markReady() // P1：listen 成功后健康检查才返回 200，关停时再置回 503
  log.info(`服务启动 http://localhost:${PORT}`, { port: PORT, node: process.version })
  const tenantMode = describeTenantMode()
  log.info(`[tenant] 入口模式：${tenantMode.entry}`, tenantMode)
  if (process.env.NODE_ENV === 'production' && tenantMode.hostMode && !tenantMode.baseDomain) {
    log.warn('[tenant] TENANT_HOST_MODE=1 但未设 TENANT_BASE_DOMAIN：任意 Host 头都能选租户，生产务必设置域名白名单')
  }
  // 模型接入点：内网私有化部署连客户自建网关（DEEPSEEK_BASE_URL），公有云走官方地址。
  // 启动时打一行，是因为"配置写了但没生效"在现场只能靠这个确认——.env 改了忘重启、
  // 或者变量名拼错，都会在这里暴露成 endpoint=official。
  const modelEndpoint = require('./model-provider').describeProvider()
  log.info(`[model] 接入点：${modelEndpoint.endpoint}${modelEndpoint.baseURL ? ' (' + modelEndpoint.baseURL + ')' : ''}`, modelEndpoint)
  // 离线体检：启动时就明确当前检索模式，避免"上线后第一次检索才发现没模型"的现场排障。
  // 这是三层方案的第③层——自检结果同时进 /api/health 的 retrievalMode 字段。
  log.info('[embedding] 检索模式：' + require('./rag-vector').describeEmbeddingMode())
  // 可选预热：embedding 模型首次加载要下载几百 MB，让第一个用户等太久。
  // 默认关（省内存），云上设 WARMUP_EMBEDDING=1 才在后台预热，且不阻塞健康检查。
  //
  // 预热走 worker 线程：worker 里加载模型，主线程不参与推理，
  // 预热期间事件循环依然可用（这正是把推理挪出主线程的意义）。
  // bm25-only 模式（没模型、禁下载）跳过预热：getEmbedding 会直接返回零向量，
  // 起 worker 只会立即失败并记一条无意义的告警。
  if (process.env.WARMUP_EMBEDDING === '1' && require('./rag-vector').getEmbeddingMode() === 'vector') {
    require('./rag-vector').getEmbedding('预热')
      .then(() => log.info('[warmup] embedding 模型已就绪'))
      .catch(err => log.warn('[warmup] 模型预热失败，将在首次检索时重试', { error: err?.message }))
  }
  // 备份在 listen 之后再起：先让服务能接请求，再去做可能耗时的 IO
  startAutoBackup()
  // MCP 初始化放后台：外部 server（npx 拉包/远端 HTTP）可能慢，
  // 不能让它挡住健康检查；首个聊天请求里也会 await 同一个 promise 兜底。
  initMcp()
    .then(() => {
      const list = listMcpServers()
      if (list.length) {
        log.info('[mcp] 初始化完成', { servers: list.map(item => ({ name: item.name, connected: item.connected, tools: item.toolCount })) })
      }
    })
    .catch(err => log.error('[mcp] 初始化失败', { error: err?.message })) // 理论上 initMcp 不 reject，保底
  // 清理过期聊天图片（默认 30 天，CHAT_IMAGE_TTL_DAYS 可调），只在启动时跑一次：
  // 本地磁盘型存储不需要定时任务的精度，启动即清更省事
  try {
    const removed = pruneImages(Number(process.env.CHAT_IMAGE_TTL_DAYS) || 30)
    if (removed) log.info('[image] 已清理过期聊天图片', { removed })
  } catch (err) {
    log.error('[image] 清理过期图片失败', { error: err?.message })
  }
})

// P1 优雅关闭：收到 SIGTERM 后先让健康检查转 503、停止接新连接，
// 等正在流式回答的 SSE 跑完（最多 20 秒）再关库退出，避免 pm2 restart 掐断用户回答。
attachGraceful(server)
