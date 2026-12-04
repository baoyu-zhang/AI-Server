/**
 * test-image-gen.cjs —— 生图工具回归
 *
 * 测什么：
 *  1. 响应兼容三种字段名（images[].url / data[].url / b64_json），
 *    这是文档页抓不到时最容易悄悄失效的地方；
 *  2. 无 key / HTTP 错误 / 空响应都返回可读错误，不能抛异常打断整轮对话；
 *  3. 图片落盘走 image-store 的 saveImage（签名 URL 链路），不把 base64 塞进消息；
 *  4. 工具注册进了 createTools，且 onImagePart hook 会被调用（CUSTOM 旁路的入口）。
 *
 * 隔离：APP_DATA_DIR 指 /tmp；fetch 与 image-store 全部 mock，不联网、不碰正式库。
 */
process.env.APP_DATA_DIR = '/tmp/test-image-gen'
process.env.IMAGE_GEN_API_KEY = 'test-key'
process.env.IMAGE_GEN_BASE_URL = 'https://mock.example.com/v1'

const fs = require('node:fs')
fs.rmSync('/tmp/test-image-gen', { recursive: true, force: true })
fs.mkdirSync('/tmp/test-image-gen', { recursive: true })

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

// ---- mock image-store：记录落盘参数，返回签名 URL ----
const savedCalls = []
const storePath = require.resolve('./image-store')
require.cache[storePath] = {
  id: storePath, filename: storePath, loaded: true, children: [], paths: [],
  exports: {
    saveImage: (args) => { savedCalls.push(args); return { fileId: args.fileId, url: `/api/chat-images/${args.fileId}?sig=mock` } }
  }
}

const { generateImage, extractImage } = require('./image-gen')

// ---- mock fetch ----
const realFetch = global.fetch
let fetchPlan = []
const fetchSeen = []
global.fetch = async (url, opts) => {
  const step = fetchPlan.shift()
  if (!step) throw new Error('unexpected fetch')
  fetchSeen.push({ url, opts })
  if (step.status && step.status !== 200) {
    return { ok: false, status: step.status, text: async () => step.body || '' }
  }
  return { ok: true, status: 200, json: async () => step.json, arrayBuffer: async () => step.buffer }
}

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01])

async function main() {
  console.log('\n=== 响应格式兼容 ===')
  check('images[].url', extractImage({ images: [{ url: 'https://x/a.png' }] }).url === 'https://x/a.png')
  check('data[].url', extractImage({ data: [{ url: 'https://x/b.png' }] }).url === 'https://x/b.png')
  check('data[].b64_json', extractImage({ data: [{ b64_json: 'QUJD' }] }).b64 === 'QUJD')
  check('images[].b64_json', extractImage({ images: [{ b64_json: 'QUJD' }] }).b64 === 'QUJD')
  check('output.images', extractImage({ output: { images: [{ url: 'https://x/c.png' }] } }).url === 'https://x/c.png')
  check('顶层 url', extractImage({ url: 'https://x/d.png' }).url === 'https://x/d.png')
  check('空响应不炸', !extractImage({}).url && !extractImage({}).b64)
  check('image_url 别名', extractImage({ data: [{ image_url: 'https://x/e.png' }] }).url === 'https://x/e.png')

  console.log('\n=== URL 返回（下载后落盘）===')
  savedCalls.length = 0
  fetchSeen.length = 0
  fetchPlan = [
    { json: { images: [{ url: 'https://x/gen.png' }] } },
    { buffer: PNG.buffer.slice(PNG.byteOffset, PNG.byteOffset + PNG.byteLength) }
  ]
  const stages = []
  const r1 = await generateImage({ prompt: '一只橘猫', userId: 'u1', onStage: s => stages.push(s) })
  check('拿到本地签名 URL', r1.url.startsWith('/api/chat-images/'), r1.url)
  check('落盘一次', savedCalls.length === 1)
  check('userId 透传隔离', savedCalls[0].userId === 'u1')
  check('mime 从魔数识别', savedCalls[0].mime === 'image/png', savedCalls[0].mime)
  check('生成与保存都有播报', stages.length === 2, JSON.stringify(stages))
  check('请求体带 model/prompt/image_size', (() => {
    const body = JSON.parse(fetchSeen[0].opts.body)
    return body.model && body.prompt === '一只橘猫' && body.image_size === '1024x1024'
  })())
  check('Authorization 用 Bearer', fetchSeen[0].opts.headers.Authorization === 'Bearer test-key')

  console.log('\n=== base64 返回（不下载）===')
  savedCalls.length = 0
  fetchSeen.length = 0
  fetchPlan = [{ json: { data: [{ b64_json: PNG.toString('base64') }] } }]
  const r2 = await generateImage({ prompt: '测试', userId: 'u2', size: '1792x1024' })
  check('base64 直接落盘', savedCalls.length === 1 && r2.url.startsWith('/api/chat-images/'))
  check('尺寸参数透传', JSON.parse(fetchSeen[0].opts.body).image_size === '1792x1024')
  fetchSeen.length = 0
  fetchPlan = [{ json: { data: [{ b64_json: PNG.toString('base64') }] } }]
  await generateImage({ prompt: 'x', userId: 'u3', size: '999x999' })
  check('非法尺寸回退默认', JSON.parse(fetchSeen[0].opts.body).image_size === '1024x1024')

  console.log('\n=== 失败降级 ===')
  const savedKey = process.env.IMAGE_GEN_API_KEY
  delete process.env.IMAGE_GEN_API_KEY
  await assertError('无 key 可读错误', () => generateImage({ prompt: 'x', userId: 'u' }), /IMAGE_GEN_API_KEY/)
  process.env.IMAGE_GEN_API_KEY = savedKey

  fetchPlan = [{ status: 429, body: 'rate limit' }]
  await assertError('HTTP 错误带状态码', () => generateImage({ prompt: 'x', userId: 'u' }), /429.*rate limit/)

  fetchPlan = [{ json: { data: [] } }]
  await assertError('空响应可读错误', () => generateImage({ prompt: 'x', userId: 'u' }), /没有返回图片/)

  console.log('\n=== 工具注册与 hook ===')
  const { createTools } = require('./agui-tools')
  const hooks = []
  const tools = createTools('s1', 'u1', { onImagePart: p => hooks.push(p) })
  check('generate_image 已注册', typeof tools.generate_image === 'object' && typeof tools.generate_image.execute === 'function')
  check('入参 schema 校验 prompt', (() => {
    const schema = tools.generate_image.inputSchema
    return !!schema && typeof schema.safeParse === 'function'
  })())

  // 工具 execute：成功时调 onImagePart，失败时返回错误文本（不抛）
  fetchPlan = [{ json: { data: [{ b64_json: PNG.toString('base64') }] } }]
  const result = await tools.generate_image.execute({ prompt: '一只狗' }, { toolCallId: 'tc1' })
  check('成功调用 onImagePart', hooks.length === 1 && hooks[0].url.startsWith('/api/chat-images/'), JSON.stringify(hooks))
  check('返回值是可读文本', typeof result === 'string' && result.includes('已生成图片'), String(result).slice(0, 60))

  delete process.env.IMAGE_GEN_API_KEY
  const failResult = await tools.generate_image.execute({ prompt: '一只狗' }, { toolCallId: 'tc2' })
  check('失败返回文本而非抛异常', typeof failResult === 'string' && failResult.includes('生图失败'), String(failResult).slice(0, 80))
  process.env.IMAGE_GEN_API_KEY = savedKey

  global.fetch = realFetch
  console.log(`\n结果：${passed} 通过，${failed} 失败`)
  process.exit(failed ? 1 : 0)
}

async function assertError(name, fn, pattern) {
  try {
    await fn()
    check(name, false, '应当抛错但没有')
  } catch (err) {
    check(name, pattern.test(err.message), err.message)
  }
}

main().catch(err => {
  global.fetch = realFetch
  console.error(err)
  process.exit(1)
})
