/**
 * routes/error-handler.js —— 404 兜底与统一错误出口
 *
 * 从 index.js 抽出（原 2606~2637 行）。必须挂在所有路由之后：
 *   - /api 未匹配的路径统一返回 JSON，不再落到 Express 默认的 HTML 404
 *     （前端按 JSON 解析时拿到一堆 HTML，报出难以理解的错误）；
 *   - 运维告警要挂在统一错误出口【之前】：那个出口会 res.json() 终结响应、
 *     不再 next(err)，挂在它之后错误就传不到 noteError，阈值永远攒不起来。
 *
 * multer 的错误不进路由 try/catch，是在中间件层 next(err) 抛的，
 * 没有这个中间件时传一个 .doc 会拿到 Express 默认 HTML 500 页。
 */
const multer = require('multer')
const { attachOpsAlert } = require('../ops-alert')
const { getRequestId } = require('../runtime')
const { MAX_FILE_SIZE } = require('./documents')

function registerErrorHandlers(app) {
  // 只拦 /api——非 API 路径的 GET 已被 public 里的 SPA fallback 接管，这里不碰。
  app.use((req, res, next) => {
    if (!req.path.startsWith('/api')) return next()
    res.status(404).json({ error: '接口不存在', path: req.path, requestId: getRequestId() })
  })

  attachOpsAlert(app)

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
}

module.exports = { registerErrorHandlers }
