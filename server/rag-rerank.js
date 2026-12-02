/**
 * 重排（Rerank）模块
 * ------------------------------------------------------------------
 * 定位：混合检索（向量 + BM25）之后，用 cross-encoder 对候选片段做精排。
 *
 * 为什么需要它：
 *   BM25 + 向量双路召回解决"找得到"，但对语义改述、跨文档长查询，
 *   两路的相对名次不稳定（比如语义匹配但词频不够的片段被 BM25 排在 20 名开外）。
 *   cross-encoder 把 query 和 candidate 拼接起来一起过 Transformer，
 *   给出"这对 pair 是否相关"的独立分数——这是双路召回/融合做不到的。
 *
 * 接入点：rag-vector.js 的 hybridSearch（融合后、截断前）。
 * 架构约束：
 *   - 无模型 / 显式关闭时 → 跳过重排，完全回退到"双路召回 + RRF"的旧行为，零影响；
 *   - 模型在本地跑（复用 @xenova/transformers 的模型缓存目录），不联网；
 *   - 重排只在候选池 ≥ 3 时才启动（候选太少时重排反而噪声）。
 *
 * 配置（.env）：
 *   RAG_RERANK_ENABLED = 1   → 开启重排（默认 0）
 *   RAG_RERANK_MODEL   = X   → 模型名（默认 Xenova/bge-reranker-v2-m3）
 *
 * 模型选择：
 *   - bge-reranker-v2-m3：多语种，含中文，~230MB FP16，rerank 效果业界前三；
 *   - bge-reranker-large：纯中文稍好，~1.3GB，对 CPU 不友好；
 *   - bge-reranker-base：轻量，~400MB，速度快但精度略降。
 */

const DEFAULT_MODEL = 'Xenova/bge-reranker-v2-m3';
const RAG_RERANK_ENABLED = process.env.RAG_RERANK_ENABLED === '1';
const RAG_RERANK_MODEL = process.env.RAG_RERANK_MODEL || DEFAULT_MODEL;
// pipeline 初始化超时（毫秒）：内网连不上时 fetch 可能挂几十秒，超时直接降级
const PIPELINE_INIT_TIMEOUT_MS = Math.max(5000, Number(process.env.RAG_RERANK_INIT_TIMEOUT_MS) || 15000);

let rerankPipeline = null;
let pipelineInitPromise = null;

/**
 * 懒加载 cross-encoder pipeline
 * ------------------------------------------------------------------
 * 用 transformers.js 的 text-classification pipeline 跑 rerank：
 *   bge-reranker 系列是 sentence-transformers 训练的 cross-encoder，
 *   output_ids[0] 是相关度打分（sigmoid 前的 logit，值越大越相关）。
 *
 * 首次调用时才初始化，避免冷启动阻塞 + 没有 RAG 场景时白白占内存。
 * 用单例 Promise 防止并发重复初始化。
 */
async function getRerankPipeline() {
  if (rerankPipeline) return rerankPipeline;
  if (!RAG_RERANK_ENABLED) return null;

  if (!pipelineInitPromise) {
    pipelineInitPromise = (async () => {
      // 给 pipeline 初始化加超时保护：
      //   allowRemoteModels=true 但内网连不上时，transformers.js 内部的 fetch 可能挂几十秒
      //   (TCP 连接超时由 OS 决定，没有应用层兜底)。
      //   用 Promise.race 包一层，超时直接降级，不再等。
      // 注意：Promise.race 只选最先 resolve 的，但**不会**取消另一个 Promise 的底层操作——
      //   如果 pipeline 内部的 fetch 真挂住了，即使 timeout 先 resolve，那个 socket 还是会在后台等到 OS 超时。
      //   好在这对 Express 服务器无影响（只是多占一个连接，不阻塞任何请求）。
      let settled = false;
      const init = (async () => {
        try {
          const { pipeline, env: tfmEnv } = require('@xenova/transformers');
          const allow = process.env.RAG_RERANK_ALLOW_DOWNLOAD === '1' ||
                        process.env.EMBEDDING_ALLOW_DOWNLOAD === '1';
          if (allow) tfmEnv.allowRemoteModels = true;

          // quantized: true → 8-bit 量化，内存减半
          rerankPipeline = await pipeline('text-classification', RAG_RERANK_MODEL, { quantized: true });
          console.log(`[rerank] pipeline 初始化成功：${RAG_RERANK_MODEL}`);
          settled = true;
          return rerankPipeline;
        } catch (err) {
          if (!settled) { // 只在没人抢先 resolve 时记，避免和 timeout 日志打架
            console.warn(`[rerank] pipeline 初始化失败，降级跳过：${err.message}`);
          }
          rerankPipeline = null;
          settled = true;
          return null;
        }
      })();

      const timeout = new Promise(resolve =>
        setTimeout(() => {
          if (!settled) { // init 没 resolve 才打印，否则 init 的 catch 已经给了原因
            console.warn(`[rerank] pipeline 初始化超时（${PIPELINE_INIT_TIMEOUT_MS}ms），降级跳过`);
          }
          rerankPipeline = null;
          resolve(null);
        }, PIPELINE_INIT_TIMEOUT_MS)
      );

      return await Promise.race([init, timeout]);
    })();
  }
  return await pipelineInitPromise;
}

/**
 * 对候选片段做 cross-encoder 精排
 * ------------------------------------------------------------------
 * @param {string} query 用户原始查询
 * @param {Array<{id: string, content: string, ...}>} candidates 待重排候选（已经过 RRF 融合、未截断）
 * @returns {Promise<Array<{id: string, content: string, score: number, ...}>>} 重排后的候选（带 rerankScore 字段）
 */
async function rerankCandidates(query, candidates) {
  if (!RAG_RERANK_ENABLED) return candidates;
  if (!query || !candidates || candidates.length < 3) return candidates;

  const pipe = await getRerankPipeline();
  if (!pipe) return candidates; // 模型不可用 → 降级

  try {
    // 构造 query-candidate pairs：bge-reranker 接受 text_pair 格式
    const pairs = candidates.map(c => [query, c.content]);
    const output = await pipe(pairs, { truncation: true, max_length: 2048 });

    // transformers.js 返回的是 [{ label: 'LABEL_0', score: 0.xxx }] 或直接是 logits
    // bge-reranker 的 score 是 sigmoid 后的 0~1 值，越大越相关
    const sorted = candidates
      .map((c, i) => ({
        ...c,
        rerankScore: output[i]?.score ?? 0,
        score: output[i]?.score ?? c.score // 用 rerank 分覆盖融合分
      }))
      .sort((a, b) => b.score - a.score);

    return sorted;
  } catch (err) {
    console.warn(`[rerank] 精排异常，降级回原 RRF 顺序：${err.message}`);
    return candidates;
  }
}

/**
 * 重排开关状态（供上游 /api/admin/stats 查询）
 */
function getRerankStatus() {
  return {
    enabled: RAG_RERANK_ENABLED,
    model: RAG_RERANK_MODEL,
    pipelineReady: !!rerankPipeline
  };
}

module.exports = { rerankCandidates, getRerankStatus, RAG_RERANK_ENABLED };
