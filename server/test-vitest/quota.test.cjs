/* global describe, it, expect, beforeAll */
/**
 * quota.js 单测：用户级覆盖优先、自然日窗口、超限封顶、租户级 0 不限。
 * 用独立 userId + /tmp 库，不碰任何真实配额。
 */
const crypto = require('node:crypto')
const db = require('../db')
const quota = require('../quota')

const USER_ID = crypto.randomUUID()
const OTHER_ID = crypto.randomUUID()

beforeAll(() => {
  for (const id of [USER_ID, OTHER_ID]) {
    db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(id, `vitest-quota-${id.slice(0, 8)}`, 'scrypt$salt$hash', Date.now())
  }
  db.prepare('DELETE FROM model_usage WHERE user_id = ?').run(USER_ID)
  db.prepare('DELETE FROM model_usage WHERE user_id = ?').run(OTHER_ID)
})

function insertUsage(userId, tokens, createdAt = Date.now()) {
  db.prepare(`INSERT INTO model_usage (thread_id, run_id, user_id, model, input_tokens, output_tokens, total_tokens, steps, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`)
    .run(`t-${crypto.randomUUID()}`, `r-${crypto.randomUUID()}`, userId, 'test-model', 0, tokens, tokens, createdAt)
}

describe('quota.js / 生效限额', () => {
  it('用户列有值时以用户覆盖为准', () => {
    quota.setUserQuota(USER_ID, 1234)
    expect(quota.getEffectiveLimit(USER_ID)).toEqual({ limit: 1234, source: 'user' })
  })

  it('用户列为 NULL 时回落全局默认', () => {
    quota.setUserQuota(USER_ID, null)
    const got = quota.getEffectiveLimit(USER_ID)
    expect(got.source).toBe('global')
    expect(got.limit).toBe(quota.GLOBAL_DAILY_LIMIT)
  })

  it('不存在的用户返回 source=none 且不限', () => {
    expect(quota.getEffectiveLimit('not-a-user')).toEqual({ limit: 0, source: 'none' })
  })

  it('setUserQuota 拒绝非数字，避免 NaN 写进库', () => {
    expect(() => quota.setUserQuota(USER_ID, 'abc')).toThrow()
  })
})

describe('quota.js / 检查与封顶', () => {
  it('今日用量按 model_usage 聚合，昨日不计入', () => {
    db.prepare('DELETE FROM model_usage WHERE user_id = ?').run(USER_ID)
    insertUsage(USER_ID, 100)
    insertUsage(USER_ID, 50)
    insertUsage(USER_ID, 999, Date.now() - 2 * 86400000)
    expect(quota.getTodayUsage(USER_ID)).toBe(150)
  })

  it('未超限返回 allowed，remaining 为差额', () => {
    quota.setUserQuota(USER_ID, 500)
    const got = quota.checkQuota(USER_ID)
    expect(got).toMatchObject({ allowed: true, used: 150, limit: 500, remaining: 350 })
  })

  it('超限后 remaining 封顶为 0，不出现负数', () => {
    quota.setUserQuota(USER_ID, 100)
    const got = quota.checkQuota(USER_ID)
    expect(got.allowed).toBe(false)
    expect(got.remaining).toBe(0)
  })

  it('limit=0 表示不限制，remaining 用 Infinity 表达', () => {
    quota.setUserQuota(USER_ID, 0)
    const got = quota.checkQuota(USER_ID)
    expect(got.allowed).toBe(true)
    expect(got.remaining).toBe(Infinity)
  })

  it('quotaSummary 前端字段口径一致（无限制时 null 而非 0）', () => {
    quota.setUserQuota(USER_ID, null)
    const globalZero = quota.GLOBAL_DAILY_LIMIT === 0
    const summary = quota.quotaSummary(USER_ID)
    expect(summary.usedToday).toBe(150)
    expect(summary.dailyLimit).toBe(globalZero ? null : quota.GLOBAL_DAILY_LIMIT)
    if (!globalZero) expect(summary.exceeded).toBe(false)
  })

  it('租户级未设限时恒放行（默认租户零回归）', () => {
    const got = quota.checkTenantQuota()
    expect(got.allowed).toBe(true)
  })
})
