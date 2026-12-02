/* global describe, it, expect, beforeAll */
/**
 * auth.js 单测：密码哈希、会话撤销、鉴权闸门。
 * 只碰 /tmp/ai-server-vitest 里的测试用户，绝不读写正式 admin 账号。
 */
const crypto = require('node:crypto')
const db = require('../db')
const { hashPassword, verifyPassword, createSession, revokeSession, requireAuth } = require('../auth')

const USER = 'vitest-auth-user'
const USER_ID = crypto.randomUUID()

beforeAll(() => {
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(USER_ID, USER, hashPassword('correct-horse'), Date.now())
})

describe('auth.js / 密码哈希', () => {
  it('输出 scrypt$salt$hash 三段格式', () => {
    const h = hashPassword('anything')
    const parts = h.split('$')
    expect(parts).toHaveLength(3)
    expect(parts[0]).toBe('scrypt')
    expect(parts[1]).toMatch(/^[0-9a-f]{32}$/)
    expect(parts[2]).toMatch(/^[0-9a-f]{128}$/)
  })

  it('同一密码两次哈希不同（随机 salt，不能靠密文相等判断密码）', () => {
    expect(hashPassword('same-password')).not.toBe(hashPassword('same-password'))
  })

  it('正确密码通过校验', () => {
    expect(verifyPassword('correct-horse', hashPassword('correct-horse'))).toBe(true)
  })

  it('错误密码被拒绝', () => {
    const stored = hashPassword('correct-horse')
    expect(verifyPassword('wrong-horse', stored)).toBe(false)
  })

  it('大小写敏感', () => {
    const stored = hashPassword('Case-Sensitive')
    expect(verifyPassword('case-sensitive', stored)).toBe(false)
  })

  it('脏格式（非 scrypt）返回 false 而不是抛异常', () => {
    expect(verifyPassword('x', 'bcrypt$salt$hash')).toBe(false)
    expect(verifyPassword('x', 'nonsense')).toBe(false)
  })

  it('空哈希 / 奇怪字节不抛异常', () => {
    expect(verifyPassword('x', null)).toBe(false)
    expect(verifyPassword('x', 'scrypt$zz$nothex')).toBe(false)
  })
})

describe('auth.js / 会话与闸门', () => {
  it('createSession 落库，revokeSession 后 token 立即失效', () => {
    const token = createSession(USER_ID)
    expect(db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(token)?.user_id).toBe(USER_ID)
    revokeSession(token)
    expect(db.prepare('SELECT token FROM sessions WHERE token = ?').get(token)).toBeUndefined()
  })

  it('requireAuth 缺 Bearer 凭证直接 401', () => {
    const res = { statusCode: 0, status(c) { this.statusCode = c; return this }, json() { return this } }
    let nextCalled = false
    requireAuth({ headers: {} }, res, () => { nextCalled = true })
    expect(res.statusCode).toBe(401)
    expect(nextCalled).toBe(false)
  })
})
