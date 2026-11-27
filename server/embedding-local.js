/**
 * embedding-local.js —— 离线优先的 embedding 可用性管理
 *
 * ===== 解决什么问题 =====
 * 旧行为：首次用到知识库/记忆检索时才 pipeline('feature-extraction', ...)，
 * 若本地没模型就去 Hugging Face（默认 hf-mirror）现场下载几百 MB。
 * 在不能出网的客户现场，这一步要么超时卡住、要么失败，表现是
 * 「服务起来了，但第一次提问一直转圈」——交付现场极难定位。
 *
 * ===== 三层方案里本模块的位置 =====
 *   ① 默认镜像（不带模型）：运行时禁止联网下载；探测不到模型 → bm25-only 模式，
 *      写入侧用占位向量、检索侧跳过向量路，只用 BM25。系统照常启动、照常问答。
 *   ② 离线镜像（Dockerfile.offline 内置模型）：探测到模型 → vector 模式，
 *      走完整的「向量 + BM25 混合检索」。
 *   ③ 启动自检：getEmbeddingMode() 把当前模式暴露给 /api/health 和启动日志。
 *
 * ===== 为什么默认禁止下载（allowRemoteModels=false）=====
 * 「现场下载」是所有等待/失败的根源。禁止之后：
 *   - 有模型：pipeline 命中本地文件，零联网、毫秒级加载；
 *   - 没模型：pipeline 根本不会被调用（检索侧的向量路被跳过），不存在卡住。
 * 本地开发/构建机需要拉模型时，显式设 EMBEDDING_ALLOW_DOWNLOAD=1，
 * 或走 scripts/prefetch-model.mjs（它自己设 allowRemoteModels=true，不依赖本模块）。
 *
 * ===== 占位向量（bm25-only 模式）=====
 * BM25 的语料目前从 vectra 索引的 metadata.content 构建（见 rag-vector.js getBm25Index），
 * 所以文档即使没有真向量也必须能进索引，否则 BM25 也是空的。
 * 因此无模型时写入一个固定维度的零向量占位：
 *   - 写入路径完全不变（删除/列表/对账都照常工作）；
 *   - 检索路径在 bm25-only 模式下跳过向量路，零向量不参与打分；
 *   - 将来换成带模型的镜像后，存量零向量需要重建索引才有语义召回（文档里已说明）。
 */

const fs = require('node:fs')
const path = require('node:path')
const { env } = require('@xenova/transformers')

const MODEL = process.env.EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5'
// bge-small-zh-v1.5 输出 512 维。若将来换模型且维度不同，用 EMBEDDING_DIM 覆盖，
// 否则占位向量维度与真实向量不一致会导致 vectra 索引混乱。
const EMBEDDING_DIM = Math.max(1, parseInt(process.env.EMBEDDING_DIM || '512', 10) || 512)

// 是否允许运行时联网下载：默认禁止。这是「不再现场下载几百 MB」的核心开关。
const ALLOW_DOWNLOAD = process.env.EMBEDDING_ALLOW_DOWNLOAD === '1'

// 关键：必须在任何 pipeline() 调用之前设置。transformers.js 的 env 是模块级单例，
// 主线程与 worker 各自 require 本模块，各自设置一次，互不干扰。
env.allowRemoteModels = ALLOW_DOWNLOAD
env.allowLocalModels = true

// cacheDir 解析口径必须与 rag-vector.js 完全一致：设了 TRANSFORMERS_CACHE 就用它，
// 否则云上用 PATHS.MODEL_CACHE_DIR，本机保持 transformers 默认值。
// 探测只认 env.cacheDir 这一处 —— 跟着真实加载路径走，才不会出现"探测说有、实际读另一个目录"的错配。
if (process.env.TRANSFORMERS_CACHE) {
  env.cacheDir = process.env.TRANSFORMERS_CACHE
} else {
  try {
    const { PATHS } = require('./paths')
    if (PATHS.MODEL_CACHE_DIR) env.cacheDir = PATHS.MODEL_CACHE_DIR
  } catch { /* paths 尚未就绪时忽略 */ }
}

function resolveCacheDir() {
  return env.cacheDir || null
}

/**
 * 列出所有可能的模型根目录（不同 transformers.js 版本布局不同，全探一遍）：
 *   - <cache>/Xenova/bge-small-zh-v1.5        （node 2.x 实际布局，用完整 model id）
 *   - <cache>/bge-small-zh-v1.5               （只用末段的旧布局）
 *   - <cache>/models--Xenova--bge-small-zh-v1.5/snapshots/<hash>  （HF hub 官方格式）
 * 关键：必须包含"完整 model id"那一层，否则本机明明有模型也会误判成 bm25-only。
 */
function modelRoots() {
  const base = resolveCacheDir()
  if (!base) return []
  const short = MODEL.split('/').pop() // bge-small-zh-v1.5
  const hubName = 'models--' + MODEL.replace('/', '--')

  const roots = [
    path.join(base, MODEL), // <base>/Xenova/bge-small-zh-v1.5（node 2.x 实际布局）
    path.join(base, short)  // <base>/bge-small-zh-v1.5（旧布局）
  ]
  // HF hub 格式：snapshots/<hash>/ 下才是真正的文件，枚举一层
  const snapBase = path.join(base, hubName, 'snapshots')
  try {
    for (const entry of fs.readdirSync(snapBase, { withFileTypes: true })) {
      if (entry.isDirectory()) roots.push(path.join(snapBase, entry.name))
    }
  } catch { /* 该布局不存在，跳过 */ }
  return roots
}

/** 模型权重文件的候选路径 */
function modelWeightCandidates() {
  const weights = []
  for (const root of modelRoots()) {
    weights.push(path.join(root, 'onnx', 'model_quantized.onnx'))
    weights.push(path.join(root, 'onnx', 'model.onnx'))
  }
  return weights
}

/** 本地是否已有完整模型权重（只要一个权重文件非空即判定可用） */
function hasLocalModel() {
  for (const file of modelWeightCandidates()) {
    try {
      if (fs.statSync(file).size > 0) return true
    } catch { /* 文件不存在，继续找下一个候选 */ }
  }
  return false
}

let vectorMode = null // 懒判定：首次调用时探测一次，之后固定（运行期不会变）

/**
 * 当前是否处于「向量模式」。
 * ALLOW_DOWNLOAD=1 时即使本地没有也算向量模式——pipeline 会去下载（本地开发用途）。
 */
function isVectorMode() {
  if (vectorMode === null) vectorMode = ALLOW_DOWNLOAD || hasLocalModel()
  return vectorMode
}

/** 'vector' = 向量+BM25 混合；'bm25' = 仅 BM25 关键词检索 */
function getEmbeddingMode() {
  return isVectorMode() ? 'vector' : 'bm25'
}

/** 给人看的一句话描述，用于启动日志 / 健康检查 */
function describeMode() {
  return isVectorMode()
    ? `vector（本地模型 ${MODEL} 可用，向量 + BM25 混合检索）`
    : `bm25-only（本地未找到模型权重，已禁用联网下载，仅用 BM25 关键词检索）`
}

/** 固定维度的零向量，仅用于 bm25-only 模式下的占位写入 */
function zeroVector() {
  return new Array(EMBEDDING_DIM).fill(0)
}

module.exports = {
  MODEL,
  EMBEDDING_DIM,
  ALLOW_DOWNLOAD,
  isVectorMode,
  getEmbeddingMode,
  describeMode,
  hasLocalModel,
  zeroVector
}
