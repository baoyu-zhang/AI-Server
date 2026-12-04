/**
 * server/bootstrap.js —— 启动期初始化、自检与后台任务
 *
 * 从 index.js 抽出（原 284~297、2641~2690 行）。入口只负责"装配 + listen"，
 * 启动时要打印什么、要起哪些后台任务、配置缺什么就拒绝启动，都收敛到这里。
 *
 * 为什么值得独立：私有化一客户一部署，现场报障第一句话就是"你跑的是哪版、
 * 连的哪个网关、用的哪个场景"。这些诊断信息原来埋在 2695 行入口的 listen 回调里，
 * 改一次要翻半天；现在集中在一个文件，加一个字段只动一处。
 */
const { log } = require('./logger')
const { initVectorStore, getEmbeddingMode, describeEmbeddingMode, getEmbedding } = require('./rag-vector')
const { initMemoryVectorStore } = require('./memory-vector')
const { describeTenantMode } = require('./tenant-resolve')
const { describeProvider } = require('./model-provider')
const { describeScenario } = require('./scenario-registry')
const { printConfigCheck } = require('./config-check')
const { startAutoBackup } = require('./backup')
const { initMcp, listMcpServers } = require('./mcp-client')
const { pruneImages } = require('./image-store')
const { startWebhookRetryLoop } = require('./webhook-store')

/** 向量索引初始化：失败不阻断启动，检索会降级成关键词/按重要性选取 */
function initStores() {
  initVectorStore().catch(err => console.error('向量库初始化失败', err))
  // 记忆索引独立于知识库索引（避免 BM25 的 df/idf 被记忆污染）
  initMemoryVectorStore().catch(err => console.error('记忆向量索引初始化失败（记忆检索将降级）', err))
}

/** 缺 API Key 直接拒绝启动；配置自检只打印核对表、不改变行为 */
function checkConfig() {
  const key = process.env.DEEPSEEK_API_KEY
  if (!key) {
    console.error('❌ .env 缺少 DEEPSEEK_API_KEY')
    process.exit(1)
  }
  // 重点是「能启动但行为不对」的项：网关地址、场景名、Host 白名单、许可口径
  printConfigCheck()
}

function logStartup(port) {
  log.info(`服务启动 http://localhost:${port}`, { port, node: process.version })
  const tenantMode = describeTenantMode()
  log.info(`[tenant] 入口模式：${tenantMode.entry}`, tenantMode)
  if (process.env.NODE_ENV === 'production' && tenantMode.hostMode && !tenantMode.baseDomain) {
    log.warn('[tenant] TENANT_HOST_MODE=1 但未设 TENANT_BASE_DOMAIN：任意 Host 头都能选租户，生产务必设置域名白名单')
  }
  // 内网私有化部署连客户自建网关，公有云走官方地址。"配置写了但没生效"在现场
  // 只能靠这行确认——.env 改了忘重启、变量名拼错，都会暴露成 endpoint=official。
  const modelEndpoint = describeProvider()
  log.info(`[model] 接入点：${modelEndpoint.endpoint}${modelEndpoint.baseURL ? ' (' + modelEndpoint.baseURL + ')' : ''}`, modelEndpoint)
  // 离线体检：启动时就明确当前检索模式，避免"上线后第一次检索才发现没模型"。
  log.info('[embedding] 检索模式：' + describeEmbeddingMode())
  // 不同客户装的是不同场景，日志里这行直接确认这台机器跑的是哪个场景
  const scenarioInfo = describeScenario()
  log.info(`[scenario] 生效场景：${scenarioInfo.label}（${scenarioInfo.id}），业务字段：${scenarioInfo.bizFields.join(' / ')}`)
}

function startBackgroundJobs() {
  // 可选预热：默认关（省内存），云上设 WARMUP_EMBEDDING=1 才在后台预热，且不阻塞健康检查。
  // 走 worker 线程，主线程不参与推理；bm25-only 模式没有模型可加载，跳过。
  if (process.env.WARMUP_EMBEDDING === '1' && getEmbeddingMode() === 'vector') {
    getEmbedding('预热')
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
    .catch(err => log.error('[mcp] 初始化失败', { error: err?.message }))
  // 清理过期聊天图片（默认 30 天），本地磁盘型存储不需要定时器精度，启动即清
  try {
    const removed = pruneImages(Number(process.env.CHAT_IMAGE_TTL_DAYS) || 30)
    if (removed) log.info('[image] 已清理过期聊天图片', { removed })
  } catch (err) {
    log.error('[image] 清理过期图片失败', { error: err?.message })
  }
  // Webhook 重试轮询：先手动跑一轮捡起重启期间到期的任务，之后每 30s 一轮。
  // 状态在 SQLite：进程重启不丢任务，这是选轮询而不是内存定时器的理由。
  try {
    startWebhookRetryLoop()
    log.info('[webhook] 重试轮询已启动')
  } catch (err) {
    log.error('[webhook] 重试轮询启动失败', { error: err?.message })
  }
}

module.exports = { initStores, checkConfig, logStartup, startBackgroundJobs }
