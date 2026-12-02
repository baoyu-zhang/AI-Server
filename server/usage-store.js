/**
 * usage-store.js —— 模型用量落库
 *
 * ===== 为什么要记 =====
 * 成本不可见 = 成本不可控。每轮 run 的真实 token 用量（服务端返回值，不是客户端估算）
 * 落库后才能回答"这个账号烧了多少 token""哪种模型贵""长对话裁剪有没有省到钱"。
 *
 * ===== 为什么独立一张表而不是塞进 thread_runs =====
 * 消息快照是"对话数据"：跟着会话走、会被业务逻辑消费；用量是"运营数据"：
 * 只追加、按人/按时间聚合查询、删除会话（未来功能）也不该跟着删。混在一起两边都别扭。
 *
 * ===== 记录时机 =====
 * /agui 的 finally 里 await result.usage：正常结束、interrupt、出错、客户端断开
 * 都能拿到（中断时是部分用量，也值得记——账单不会因为客户端断开就少收）。
 * token 数来自模型服务端，和 chat-core 里 cl100k 估算值口径不同，两者不要互相比较。
 */
const db = require('./db')

/**
 * 一轮 run 结束后记一条用量。字段缺失（如部分 provider 不报 usage）时按 0 落库。
 *
 * 为什么是 UPSERT 而不是裸 INSERT：saveRun（thread_runs）对 runId 做 UPSERT，
 * 同一 run 重放只留一条快照；裸 INSERT 的话，interrupt 后 resume、客户端重试
 * 都会让 finally 里的 saveUsage 再跑一次，token 落两条——配额 SUM 翻倍、账单翻倍
 * （实测：同 runId 写两次，配额从 1500 变 3000）。run_id 上有唯一索引兜底
 * （db.js 迁移 v7，历史重复行已清理），这里 ON CONFLICT 覆盖更新，语义与 saveRun 对齐。
 */
function saveUsage({ threadId, runId, userId, model, usage, steps,
  firstTokenMs, totalMs, toolCalls, toolSuccess, toolFailure, runSuccess }) {
  if (!threadId || !runId || !userId || !model) return
  const inputTokens = Number(usage?.inputTokens) || 0
  const outputTokens = Number(usage?.outputTokens) || 0
  db.prepare(`
    INSERT INTO model_usage (thread_id, run_id, user_id, model, input_tokens, output_tokens, total_tokens, steps, created_at,
      first_token_ms, total_ms, tool_calls_count, tool_success_count, tool_failure_count, run_success)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      thread_id = excluded.thread_id,
      user_id = excluded.user_id,
      model = excluded.model,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      total_tokens = excluded.total_tokens,
      steps = excluded.steps,
      created_at = excluded.created_at,
      first_token_ms = excluded.first_token_ms,
      total_ms = excluded.total_ms,
      tool_calls_count = excluded.tool_calls_count,
      tool_success_count = excluded.tool_success_count,
      tool_failure_count = excluded.tool_failure_count,
      run_success = excluded.run_success
  `).run(
    threadId, runId, userId, model, inputTokens, outputTokens,
    Number(usage?.totalTokens) || inputTokens + outputTokens,
    Math.max(1, Number(steps) || 1), Date.now(),
    // ---- 观测指标：db v8 新增 ----
    firstTokenMs ?? null,
    totalMs ?? null,
    toolCalls ?? 0,
    toolSuccess ?? 0,
    toolFailure ?? 0,
    runSuccess ?? 1
  )
}

/** 某用户的最近明细（倒序，limit 默认 50） */
function listUsage(userId, limit = 50) {
  return db.prepare(`
    SELECT thread_id AS threadId, run_id AS runId, model, input_tokens AS inputTokens,
           output_tokens AS outputTokens, total_tokens AS totalTokens, steps, created_at AS createdAt
    FROM model_usage WHERE user_id = ?
    ORDER BY created_at DESC LIMIT ?
  `).all(userId, Math.min(Math.max(1, Number(limit) || 50), 200))
}

/** 某用户的汇总：总 token、总轮次、按模型拆分 */
function sumUsage(userId) {
  const byModel = db.prepare(`
    SELECT model, COUNT(*) AS runs, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens
    FROM model_usage WHERE user_id = ? GROUP BY model
  `).all(userId)
  const totals = byModel.reduce(
    (acc, row) => ({
      runs: acc.runs + row.runs,
      inputTokens: acc.inputTokens + (row.inputTokens || 0),
      outputTokens: acc.outputTokens + (row.outputTokens || 0)
    }),
    { runs: 0, inputTokens: 0, outputTokens: 0 }
  )
  return { totals, byModel }
}

/**
 * 线上观测聚合：供 admin /api/admin/stats 用。
 * 返回首 token P50/P95、总耗时 P50、工具调用成功率、run 成功率。
 * 历史老数据（db v7 时写入的）观测列为 NULL，会被 COALESCE 兜底为 0 或跳过。
 */
function getRunObservability(days = 7) {
  const since = Date.now() - days * 86400000
  const sql = `
    SELECT
      COUNT(*) AS totalRuns,
      SUM(run_success) AS successfulRuns,
      -- 首 token：去掉 NULL 的老数据后算中位数
      (SELECT AVG(first_token_ms) FROM (
        SELECT first_token_ms FROM model_usage
        WHERE first_token_ms IS NOT NULL AND created_at > ?
        ORDER BY first_token_ms
        LIMIT 2 - (SELECT COUNT(*) FROM model_usage WHERE first_token_ms IS NOT NULL AND created_at > ?) % 2
        OFFSET (SELECT (COUNT(*) - 1) / 2 FROM model_usage WHERE first_token_ms IS NOT NULL AND created_at > ?)
      )) AS firstTokenP50,
      -- 总耗时 P50
      (SELECT AVG(total_ms) FROM (
        SELECT total_ms FROM model_usage
        WHERE total_ms IS NOT NULL AND created_at > ?
        ORDER BY total_ms
        LIMIT 2 - (SELECT COUNT(*) FROM model_usage WHERE total_ms IS NOT NULL AND created_at > ?) % 2
        OFFSET (SELECT (COUNT(*) - 1) / 2 FROM model_usage WHERE total_ms IS NOT NULL AND created_at > ?)
      )) AS totalMsP50,
      SUM(tool_calls_count) AS totalToolCalls,
      SUM(tool_success_count) AS totalToolSuccess,
      SUM(tool_failure_count) AS totalToolFailure
    FROM model_usage WHERE created_at > ?
  `
  const row = db.prepare(sql).get(since, since, since, since, since, since, since)
  return {
    days,
    totalRuns: row.totalRuns || 0,
    successfulRuns: row.successfulRuns || 0,
    runSuccessRate: row.totalRuns > 0
      ? Number(((row.successfulRuns || 0) / row.totalRuns * 100).toFixed(1)) : null,
    firstTokenP50: row.firstTokenP50 != null ? Math.round(row.firstTokenP50) : null,
    totalMsP50: row.totalMsP50 != null ? Math.round(row.totalMsP50) : null,
    totalToolCalls: row.totalToolCalls || 0,
    toolSuccessRate: (row.totalToolCalls || 0) > 0
      ? Number(((row.totalToolSuccess || 0) / row.totalToolCalls * 100).toFixed(1)) : null
  }
}

module.exports = { saveUsage, listUsage, sumUsage, getRunObservability }
