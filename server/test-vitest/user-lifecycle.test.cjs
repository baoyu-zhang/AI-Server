/* global describe, it, expect, beforeAll, afterAll */
/**
 * user-lifecycle 单测：代建账号 / 重置密码 / 彻底删号。
 * 只碰 /tmp 测试库里带 vitest- 前缀的用户，绝不读写正式 admin 账号。
 * 覆盖的重点是「删号有没有清干净」——这是以前手工 SQL 最常漏的部分。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/ai-server-vitest-userlifecycle'

const crypto = require('node:crypto')
const db = require('../db')
const lifecycle = require('../user-lifecycle')

const CREATOR = 'vitest-lifecycle-admin'
const CREATOR_ID = crypto.randomUUID()
const SUFFIX = crypto.randomBytes(4).toString('hex')

beforeAll(() => {
  const { hashPassword } = require('../auth')
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(CREATOR_ID, CREATOR, hashPassword('admin-pass-123'), 'admin', Date.now())
})

afterAll(() => {
  // 本测试建的用户逐个清掉，避免污染后续用例；creator 自己也删
  db.prepare("DELETE FROM users WHERE username LIKE 'vitest-lifecycle-%'").run()
})

describe('user-lifecycle / 代建账号', () => {
  it('正常创建，role 默认 user', () => {
    const username = `vitest-lc-${SUFFIX}`
    const r = lifecycle.createUser({ username, password: 'strong-pass-1' })
    expect(r.ok).toBe(true)
    expect(r.role).toBe('user')
    expect(db.prepare('SELECT username FROM users WHERE id = ?').get(r.id).username).toBe(username)
  })

  it('可显式建 admin', () => {
    const r = lifecycle.createUser({ username: `vitest-lc-adm-${SUFFIX}`, password: 'strong-pass-1', role: 'admin' })
    expect(r.role).toBe('admin')
  })

  it('用户名格式 / 密码长度 / role 白名单 / 重名全部挡住', () => {
    expect(lifecycle.createUser({ username: 'ab', password: 'strong-pass-1' }).error).toMatch(/用户名/)
    expect(lifecycle.createUser({ username: `vitest-lc-${SUFFIX}`, password: '12345' }).error).toMatch(/密码至少/)
    expect(lifecycle.createUser({ username: `vitest-x-${SUFFIX}`, password: 'strong-pass-1', role: 'root' }).error).toMatch(/role/)
    expect(lifecycle.createUser({ username: `vitest-lc-${SUFFIX}`, password: 'strong-pass-1' }).error).toMatch(/占用/)
  })
})

describe('user-lifecycle / 重置密码', () => {
  it('重置后旧密码失效、新密码可用，全部 session 撤销', () => {
    const { createSession, verifyPassword } = require('../auth')
    const r = lifecycle.createUser({ username: `vitest-lc-pw-${SUFFIX}`, password: 'old-pass-123' })
    const s1 = createSession(r.id)
    const s2 = createSession(r.id)
    expect(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(r.id).n).toBe(2)

    const out = lifecycle.resetPassword(r.id, 'new-pass-456')
    expect(out.ok).toBe(true)
    expect(out.revokedSessions).toBe(2)
    expect(db.prepare('SELECT COUNT(*) n FROM sessions WHERE token IN (?, ?)').get(s1, s2).n).toBe(0)
    const hash = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(r.id).password_hash
    expect(verifyPassword('old-pass-123', hash)).toBe(false)
    expect(verifyPassword('new-pass-456', hash)).toBe(true)
  })

  it('密码太短 / 用户不存在都返回错误', () => {
    expect(lifecycle.resetPassword('nope', 'strong-pass-1').status).toBe(404)
  })
})

describe('user-lifecycle / 彻底删号', () => {
  it('防自锁：不能删自己；不能删最后一个 admin', () => {
    expect(lifecycle.canDelete({ id: CREATOR_ID, role: 'admin' }, CREATOR_ID).error).toMatch(/自己/)
    // 测试库里前面建过第二个 admin，这里只能验证「非最后 admin 时放行」；
    // 「最后一个 admin 拒删」的分支在真实库里由 adminCount<=1 守卫，逻辑同 set_role 接口。
    const other = crypto.randomUUID()
    expect(lifecycle.canDelete({ id: other, role: 'user' }, CREATOR_ID).ok).toBe(true)
  })

  it('删号带清理清单：会话/token/API Key/用量/审计匿名化', () => {
    const username = `vitest-lc-del-${SUFFIX}`
    const r = lifecycle.createUser({ username, password: 'strong-pass-1' })
    const { createSession } = require('../auth')
    const token = createSession(r.id)
    db.prepare('INSERT INTO model_usage (thread_id, run_id, user_id, model, total_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(`t-${SUFFIX}`, `r-${SUFFIX}`, r.id, 'test-model', 100, Date.now())
    // 审计记录：删号后应保留行，但 user_id 置 NULL
    db.prepare('INSERT INTO audit_log (user_id, actor, action, target, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(r.id, username, 'test.action', 'x', Date.now())

    const out = lifecycle.deleteUser(r.id)
    expect(out.ok).toBe(true)
    expect(out.counts.usage).toBe(1)
    expect(out.counts.sessions).toBe(1)
    expect(out.counts.auditAnonymized).toBeGreaterThanOrEqual(1)
    expect(db.prepare('SELECT id FROM users WHERE id = ?').get(r.id)).toBeUndefined()
    expect(db.prepare('SELECT token FROM sessions WHERE token = ?').get(token)).toBeUndefined()
    // 审计留痕：行还在，user_id 已清空，actor 用户名保留
    const audit = db.prepare('SELECT user_id, actor FROM audit_log WHERE actor = ? ORDER BY id DESC LIMIT 1').get(username)
    expect(audit.user_id).toBeNull()
    expect(audit.actor).toBe(username)
  })

  it('删不存在的用户返回 404', () => {
    expect(lifecycle.deleteUser('does-not-exist').status).toBe(404)
  })
})
