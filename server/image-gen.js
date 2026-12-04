/**
 * image-gen.js —— 外网生图（硅基流动，OpenAI 兼容的 images/generations）
 *
 * ===== 这个模块做什么 =====
 * 让模型可以调 generate_image 工具「画一张图」。工具内部：
 *   ① 调生图 API 拿到图片（URL 或 base64，两种返回格式都兼容）；
 *   ② 下载字节、落盘到项目已有的 image-store（签名 URL 链路）；
 *   ③ 返回可读文本给模型继续生成，同时通过 onImagePart 把图片推到前端正文。
 *
 * ===== 为什么落盘而不是直接把 URL/base64 塞进消息 =====
 * - base64 几 MB，进 SSE 事件和对话历史会拖垮流式、撑爆上下文；
 * - 第三方图片 URL 有防盗链/过期问题，且不安全（外站可控内容）；
 * - 项目已有 image-store：签名 URL、过期、清理、租户隔离全现成，复用它。
 *
 * ===== 为什么响应要兼容两种格式 =====
 * 硅基流动文档页抓取时被授权机制拦下，无法逐字核对字段。OpenAI 兼容接口
 * 的常见返回是 { data: [{ url }] }，硅基流动自家文档示例是 { images: [{ url }] }，
 * 部分网关给 base64（b64_json）。这里三种都认，联调时按实际返回校准即可，
 * 不会因为字段名差异就整条链路失效。
 *
 * ===== 配置（.env）=====
 *   IMAGE_GEN_API_KEY   生图服务 Key（必填；缺省时工具返回友好错误而不是抛异常）
 *   IMAGE_GEN_BASE_URL  接口地址，默认 https://api.siliconflow.cn/v1
 *   IMAGE_GEN_MODEL     模型名，默认 Tongyi-MAI/Z-Image-Turbo（快、便宜）
 *   IMAGE_GEN_SIZE      尺寸，默认 1024x1024
 *   IMAGE_GEN_TIMEOUT_MS 超时，默认 90s（生图普遍比对话慢一个量级）
 */

const { saveImage } = require('./image-store')

const DEFAULT_BASE_URL = 'https://api.siliconflow.cn/v1'
const DEFAULT_MODEL = 'Tongyi-MAI/Z-Image-Turbo'
const DEFAULT_SIZE = '1024x1024'
const DEFAULT_TIMEOUT_MS = 90000
const VALID_SIZES = new Set(['1024x1024', '1024x1792', '1792x1024', '768x1344', '1344x768', '864x1152', '1152x864'])

function config() {
  return {
    apiKey: String(process.env.IMAGE_GEN_API_KEY || '').trim(),
    baseUrl: String(process.env.IMAGE_GEN_BASE_URL || DEFAULT_BASE_URL).trim().replace(/\/+$/, ''),
    model: String(process.env.IMAGE_GEN_MODEL || DEFAULT_MODEL).trim(),
    size: String(process.env.IMAGE_GEN_SIZE || DEFAULT_SIZE).trim(),
    timeoutMs: Math.max(1000, Number(process.env.IMAGE_GEN_TIMEOUT_MS || DEFAULT_TIMEOUT_MS) || DEFAULT_TIMEOUT_MS)
  }
}

/**
 * 从生图响应里取出第一张图。
 * @returns {{url?:string, b64?:string}}
 */
function extractImage(payload) {
  const list = payload?.images || payload?.data || payload?.output?.images
  const first = Array.isArray(list) && list.length ? (list[0] || {}) : {}
  const url = typeof first.url === 'string' ? first.url
    : typeof first.image_url === 'string' ? first.image_url : ''
  const b64 = typeof first.b64_json === 'string' ? first.b64_json
    : typeof first.base64 === 'string' ? first.base64 : ''
  // 有的网关把图片直接放在顶层（无 images/data 数组），也要认
  const topUrl = typeof payload?.url === 'string' ? payload.url : ''
  const topB64 = typeof payload?.b64_json === 'string' ? payload.b64_json : ''
  return { url: url || topUrl || undefined, b64: b64 || topB64 || undefined }
}

function mimeFromMagic(buf) {
  if (buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return 'image/png'
}

/**
 * 生成一张图并落盘，返回本地签名 URL + 元数据。
 * 失败时抛带可读 message 的 Error，由工具层转成文本返回给模型（不让整轮对话失败）。
 * @param {{prompt:string, userId:string, size?:string, onStage?:Function}} opts
 */
async function generateImage({ prompt, userId, size, onStage } = {}) {
  const cfg = config()
  if (!cfg.apiKey) {
    throw new Error('生图未配置：请在 .env 设置 IMAGE_GEN_API_KEY（硅基流动 Key）')
  }
  const text = String(prompt || '').trim()
  if (!text) throw new Error('生图提示词为空')

  const useSize = VALID_SIZES.has(size) ? size : cfg.size
  onStage?.('正在生成图片…')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs)
  let payload
  try {
    const resp = await fetch(`${cfg.baseUrl}/images/generations`, {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${cfg.apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        model: cfg.model,
        prompt: text,
        image_size: useSize,
        num_images: 1
      }),
      signal: controller.signal
    })
    if (!resp.ok) {
      const detail = (await resp.text().catch(() => '')).slice(0, 300)
      throw new Error(`生图接口返回 ${resp.status}${detail ? `：${detail}` : ''}`)
    }
    payload = await resp.json()
  } catch (err) {
    if (err?.name === 'AbortError') throw new Error(`生图超时（${cfg.timeoutMs / 1000}s），请重试或换更简单的提示词`)
    throw err
  } finally {
    clearTimeout(timer)
  }

  const { url, b64 } = extractImage(payload)
  if (!url && !b64) throw new Error('生图接口没有返回图片（既无 url 也无 b64_json），请检查模型名与账号额度')

  let buffer
  if (b64) {
    buffer = Buffer.from(b64, 'base64')
  } else {
    onStage?.('图片已生成，正在保存…')
    const imgResp = await fetch(url, { signal: AbortSignal.timeout(cfg.timeoutMs) })
    if (!imgResp.ok) throw new Error(`下载生成图片失败：HTTP ${imgResp.status}`)
    buffer = Buffer.from(await imgResp.arrayBuffer())
  }
  if (!buffer.length) throw new Error('生成图片为空')

  const mime = mimeFromMagic(buffer)
  const fileId = `gen-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
  const saved = saveImage({
    fileId,
    userId: String(userId || ''),
    fileName: `generated-${fileId}.${mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png'}`,
    mime,
    buffer
  })

  return {
    url: saved.url,
    fileId: saved.fileId,
    mime,
    size: buffer.length,
    model: cfg.model,
    prompt: text
  }
}

module.exports = { generateImage, extractImage, config: config, VALID_SIZES }
