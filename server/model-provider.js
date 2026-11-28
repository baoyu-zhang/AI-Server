/**
 * model-provider.js —— 模型接入点的唯一出口（所有调模型的代码都从这里走）
 *
 * ===== 这个模块解决什么问题 =====
 * 私有化「内网完全不出网」部署时，客户机访问不了 api.deepseek.com，
 * 必须改连客户自己内网的大模型网关（vLLM / one-api / Ollama 兼容端点）。
 * 原来 createDeepSeek({ apiKey }) 是硬编码官方地址的，改造前内网网关这条路走不通。
 *
 * 现在通过两个环境变量就能切到内网网关，一行代码不用改：
 *   DEEPSEEK_BASE_URL=http://10.0.0.9:8000/v1   指向内网网关（不设 = 官方地址，行为不变）
 *   MODEL_FAST / MODEL_REASONING / MODEL_VISION / MODEL_JUDGE  换成网关上的模型名
 * 模型名本来就已经全走环境变量（见 models.js），所以这两组变量就是完整的对接面。
 *
 * ===== 为什么单独抽一个模块，而不是改一处算一处 =====
 * 项目里有三处独立创建 provider：chat-core.js（对话）、memory-judge.js（记忆判断）、
 * score-resume.js（简历评分）。只改 chat-core 的话，客户在内网部署后，
 * 聊天能通但「记忆自动写入」和「简历评分」会静默去连官方地址然后失败——
 * 这类「主流程正常、旁路功能报错」的问题现场极难定位。所以三处必须统一。
 *
 * ===== 为什么 baseURL 要去掉尾部斜杠 =====
 * AI SDK 内部是 `${baseURL}/chat/completions` 这样拼的。
 * 用户在 .env 里写成 `http://gw/v1/`（很常见，习惯性带斜杠），拼出来就是
 * `http://gw/v1//chat/completions` —— 多数网关能容忍，但严格网关会 404。
 * 统一在这里裁掉尾部斜杠，比要求每个交付客户「记得别写斜杠」可靠得多。
 */

const { createDeepSeek } = require('@ai-sdk/deepseek')

/**
 * 读当前生效的模型接入地址。
 * 返回 null = 走 DeepSeek 官方地址（公有 SaaS、或者客户机可以出网的场景）。
 * 每次调用都重新读 env 而不是模块加载时缓存成常量：
 * 运行时切换 env（测试、运维热改）能立刻生效，也避免"改了 .env 但没重启"这类困惑。
 */
function resolveBaseUrl() {
  const raw = String(process.env.DEEPSEEK_BASE_URL || '').trim()
  if (!raw) return null
  return raw.replace(/\/+$/, '')
}

/**
 * 组装 provider 参数。
 * @param {string} apiKey 调用用的 Key（平台 Key 或租户 BYOK）
 * @returns {{apiKey:string, baseURL?:string}}
 */
function providerOptions(apiKey) {
  const baseURL = resolveBaseUrl()
  const opts = { apiKey }
  if (baseURL) opts.baseURL = baseURL
  return opts
}

/**
 * 创建一个 provider 实例。
 * @param {string} apiKey
 * @returns {import('@ai-sdk/deepseek').DeepSeekProvider}
 */
function createProvider(apiKey) {
  return createDeepSeek(providerOptions(apiKey))
}

/**
 * 给人看的当前接入配置，用于启动日志 / /api/health，
 * 让运维一眼确认「这台机器到底连的是官方还是客户内网网关」。
 * 注意：不回显 apiKey，也不回显完整 URL 里的用户名密码（只给主机部分）。
 */
function describeProvider() {
  const baseURL = resolveBaseUrl()
  if (!baseURL) return { endpoint: 'official', baseURL: null }
  let host = baseURL
  try {
    host = new URL(baseURL).host
  } catch {
    host = '(无法解析的地址)'
  }
  return { endpoint: 'custom', baseURL: host }
}

module.exports = { resolveBaseUrl, providerOptions, createProvider, describeProvider }
