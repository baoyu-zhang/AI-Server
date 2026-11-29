/**
 * routes/public.js —— 鉴权之前就必须可达的端点
 *
 * 从 index.js 抽出：品牌配置、健康检查、签名图片、前端静态托管。
 * 共同点是都不能挂 requireAuth：
 *   - 登录页还没登录，要先拿品牌配置；
 *   - 容器探针不带 token；
 *   - <img src> 发不出 Authorization 头；
 *   - 静态资源和 SPA fallback 是给"还没登录的人"用的。
 *
 * 本模块顶部把依赖各 require 一次。原入口里 health 端点内联了 4 次 require
 * （build-info / embedding-pool / rag-vector / model-provider），
 * 每次请求都走一遍 require 查找——虽然 Node 有缓存，但代码上看起来像 4 份依赖。
 */
const express = require('express')
const fs = require('fs')
const path = require('path')
const { getBranding } = require('../branding')
const { isReady, getActiveRequests, isShuttingDown } = require('../runtime')
const { getBuildInfo } = require('../build-info')
const { getStatus: getEmbeddingStatus } = require('../embedding-pool')
const { getEmbeddingMode } = require('../rag-vector')
const { describeProvider } = require('../model-provider')
const { describeTenantMode } = require('../tenant-resolve')
const { describeScenario } = require('../scenario-registry')
const { verify: verifyImageSig, readImage } = require('../image-store')
const { createTools } = require('../agui-tools')

function registerPublicRoutes(app) {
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
      // 版本与构建时间：私有化一客户一部署，客户报障时第一句话就是"你跑的是哪版"。
      // 多份部署台账也靠它做基线（见 build-info.js）。
      build: getBuildInfo(),
      activeRequests: getActiveRequests(),
      shuttingDown: isShuttingDown(),
      // embedding worker 状态：worker 挂了会自动降级到主线程同步推理，功能不中断，
      // 但性能会退化——这个字段让运维一眼看出当前跑在哪条路径上。
      embedding: getEmbeddingStatus(),
      // 离线体检：vector = 命中本地模型走向量+BM25 混合；bm25 = 未找到模型、已禁用下载，
      // 只用 BM25 关键词检索。运维用 mode 一眼判断客户现场是不是"缺模型降级"状态。
      retrievalMode: getEmbeddingMode(),
      // 多租户入口配置：生产上线后 curl /api/health 一眼确认 Host 模式和域名白名单是否真的生效
      tenantMode: describeTenantMode(),
      // 模型接入点：内网私有化部署时连的是客户自己的大模型网关（DEEPSEEK_BASE_URL），
      // 现场排障第一件事就是看这个字段——endpoint=custom 说明已切到内网网关，
      // official 说明还在连官方地址（客户机如果不出网，这里就会暴露问题）。
      modelEndpoint: describeProvider(),
      // 当前生效的业务场景：私有化交付时用来确认「这台机器配的是哪个场景」。
      // 场景决定了业务字段名（招聘用 candidateId、合同用 contractId）和
      // 挂载了哪些业务工具——排障时先看这个字段，就知道该查哪套工具。
      scenario: describeScenario(),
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
  // 注意本文件在 server/routes/ 下，比原 index.js 深一层，回头路径要多一个 ..
  const WEB_DIST = process.env.WEB_DIST || path.join(__dirname, '..', '..', 'web', 'dist')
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
}

module.exports = { registerPublicRoutes }
