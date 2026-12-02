/* global describe, it, expect, beforeAll */
/**
 * usage-store.js 单测：UPSERT 幂等（同 runId 重放不重复计费）、字段口径、聚合查询。
 * 用独立 userId + /tmp 库，不碰真实账单。
 */
const crypto = require('node:crypto')
const db = require('../db')
const { saveUsage, listUsage, sumUsage, getRunObservability } = require('../usage-store')

const USER_ID = crypto.randomUUID()

beforeAll(() => {
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(USER_ID, `vitest-usage-${USER_ID.slice(0, 8)}`, 'scrypt$salt$hash', Date.now())
  db.prepare('DELETE FROM model_usage WHERE user_id = ?').run(USER_ID)
})

function base(over = {}) {
  return {
    threadId: `t-${crypto.randomUUID()}`,
    runId: `r-${crypto.randomUUID()}`,
    userId: USER_ID,
    model: 'test-model',
    usage: { inputTokens: 100, outputTokens: 40, totalTokens: 140 },
    steps: 2,
    ...over
  }
}

describe('usage-store.js / 落库与幂等', () => {
  it('saveUsage 落库且 token 字段正确', () => {
    const row = base()
    saveUsage(row)
    const got = db.prepare('SELECT * FROM model_usage WHERE run_id = ?').get(row.runId)
    expect(got.input_tokens).toBe(100)
    expect(got.output_tokens).toBe(40)
    expect(got.total_tokens).toBe(140)
    expect(got.steps).toBe(2)
  })

  it('同 runId 写两次只留一条（配额不翻倍）', () => {
    const row = base({ runId: `r-idempotent-${crypto.randomUUID()}` })
    saveUsage(row)
    saveUsage({ ...row, usage: { inputTokens: 999, outputTokens: 0, totalTokens: 999 } })
    const rows = db.prepare('SELECT total_tokens FROM model_usage WHERE run_id = ?').all(row.runId)
    expect(rows).toHaveLength(1)
    expect(rows[0].total_tokens).toBe(999) // UPSERT 覆盖更新
  })

  it('usage 缺失时按 0 落库，不写 NaN', () => {
    const row = base({ usage: undefined, steps: undefined })
    saveUsage(row)
    const got = db.prepare('SELECT * FROM model_usage WHERE run_id = ?').get(row.runId)
    expect(got.input_tokens).toBe(0)
    expect(got.output_tokens).toBe(0)
    expect(got.total_tokens).toBe(0)
    expect(got.steps).toBe(1)
  })

  it('totalTokens 缺失时用 input+output 兜底', () => {
    const row = base({ usage: { inputTokens: 7, outputTokens: 3 } })
    saveUsage(row)
    expect(db.prepare('SELECT total_tokens FROM model_usage WHERE run_id = ?').get(row.runId).total_tokens).toBe(10)
  })

  it('关键字段缺失时直接返回，不写脏行', () => {
    saveUsage({ threadId: 't', runId: '', userId: USER_ID, model: 'm' })
    expect(db.prepare('SELECT COUNT(*) AS n FROM model_usage WHERE thread_id = ?').get('t').n).toBe(0)
  })
})

describe('usage-store.js / 查询与聚合', () => {
  it('listUsage 倒序且 limit 被夹紧到 1~200', () => {
    const all = listUsage(USER_ID, 1000)
    expect(all.length).toBeLessThanOrEqual(200)
    for (let i = 1; i < all.length; i++) expect(all[i - 1].createdAt).toBeGreaterThanOrEqual(all[i].createdAt)
    // 源码口径：Number(limit) || 50 → 0 走默认 50；负数才被夹到 1
    expect(listUsage(USER_ID, -5)).toHaveLength(1)
  })

  it('sumUsage 按模型聚合且 totals 与明细一致', () => {
    const { totals, byModel } = sumUsage(USER_ID)
    expect(totals.runs).toBe(byModel.reduce((n, r) => n + r.runs, 0))
    expect(totals.inputTokens).toBe(byModel.reduce((n, r) => n + r.inputTokens, 0))
  })

  it('getRunObservability 返回率值与 P50，不抛异常', () => {
    const s = getRunObservability(7)
    expect(s.days).toBe(7)
    expect(typeof s.totalRuns).toBe('number')
    expect(s.runSuccessRate === null || (s.runSuccessRate >= 0 && s.runSuccessRate <= 100)).toBe(true)
    expect(s.firstTokenP50 === null || typeof s.firstTokenP50 === 'number').toBe(true)
  })
})
