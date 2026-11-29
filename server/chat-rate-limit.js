/**
 * server/chat-rate-limit.js —— 两条聊天链路的频控
 *
 * 从 index.js 抽出（原 128~140 行）。维度用 userId：session 和 API key 两种凭证
 * 在这里已经统一成 req.user，一视同仁。/agui 是网页聊天、/v1 是程序调用——
 * 程序更容易写出死循环，所以上限给得更紧。
 *
 * 环境变量可调：CHAT_RATE_MAX / COMPAT_RATE_MAX / RATE_WINDOW_MS，
 * 0 表示不限制（仅调试用）。
 */
const { createRateLimit } = require('./rate-limit')

const RATE_WINDOW_MS = Math.max(1000, Number(process.env.RATE_WINDOW_MS || 60 * 1000))
const CHAT_RATE_MAX = Number(process.env.CHAT_RATE_MAX ?? 30)
const COMPAT_RATE_MAX = Number(process.env.COMPAT_RATE_MAX ?? 20)

const aguiRateLimit = CHAT_RATE_MAX > 0
  ? createRateLimit({ windowMs: RATE_WINDOW_MS, max: CHAT_RATE_MAX, key: req => req.user?.userId, name: 'agui' })
  : (req, res, next) => next()

const compatRateLimit = COMPAT_RATE_MAX > 0
  ? createRateLimit({ windowMs: RATE_WINDOW_MS, max: COMPAT_RATE_MAX, key: req => req.user?.userId, name: 'compat' })
  : (req, res, next) => next()

module.exports = { aguiRateLimit, compatRateLimit }
