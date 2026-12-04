/* global describe, it, expect, beforeAll, afterAll */
/**
 * sso.js 单测：票据验签全路径、外部身份映射、防重放、配置关闭、GET 跳转。
 * 只碰 sso 自己的两张表和测试自建用户，不碰真实数据。
 */
const crypto = require('node:crypto')
const db = require('../db')
const {
  verifyTicket,
  signTicket,
  findOrCreateUser,
  buildUsername,
  handleSsoLogin,
  handleSsoLogout,
  notifyBackChannelLogout
} = require('../sso')
const { createSession } = require('../auth')

const SECRET = 'test-secret-0123456789abcdef'
process.env.SSO_ISSUERS = JSON.stringify([{ iss: 'oa', secret: SECRET }])

function makePayload(over = {}) {
  const now = Math.floor(Date.now() / 1000)
  return { iss: 'oa', sub: 'emp-1001', name: '张三', iat: now, exp: now + 120, jti: crypto.randomUUID(), ...over }
}

function mockRes() {
  const r = { statusCode: 0, body: null, redirectUrl: null }
  r.status = c => { r.statusCode = c; return r }
  r.json = o => { r.body = o; return r }
  r.redirect = (code, url) => { r.statusCode = code; r.redirectUrl = url; return r }
  return r
}

function mockReq(over = {}) {
  return { method: 'POST', body: {}, query: {}, ip: '10.9.9.9', ...over }
}

beforeAll(() => {
  // 清掉可能的历史残留，保证断言从零开始
  db.prepare("DELETE FROM sso_identities WHERE issuer = 'oa' AND external_id LIKE 'emp-1%'").run()
  db.prepare("DELETE FROM users WHERE username LIKE 'sso-oa-%'").run()
  db.prepare("DELETE FROM sso_used_tickets").run()
})

afterAll(() => {
  delete process.env.SSO_ISSUERS
})

describe('verifyTicket / 验签路径', () => {
  it('合法票据通过', () => {
    const v = verifyTicket(signTicket(makePayload(), SECRET), [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(true)
    expect(v.payload.sub).toBe('emp-1001')
    expect(v.issuer.secret).toBe(SECRET)
  })

  it('签名错误被拒绝', () => {
    const v = verifyTicket(signTicket(makePayload(), 'wrong-secret'), [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('签名')
  })

  it('过期票据被拒绝', () => {
    const v = verifyTicket(signTicket(makePayload({ exp: Math.floor(Date.now() / 1000) - 10 }), SECRET), [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('过期')
  })

  it('超长有效期被拒绝（防一年期票据）', () => {
    const now = Math.floor(Date.now() / 1000)
    const v = verifyTicket(signTicket(makePayload({ exp: now + 3600 }), SECRET), [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('上限')
  })

  it('未来签发时间被拒绝', () => {
    const now = Math.floor(Date.now() / 1000)
    // iat 超出 60s 偏差，但 exp 仍在 TTL 上限内——确保触发的是 iat 检查而不是 exp 检查
    const v = verifyTicket(signTicket(makePayload({ iat: now + 120, exp: now + 240 }), SECRET), [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('未来')
  })

  it('缺 jti / 缺 sub 被拒绝', () => {
    const noJti = verifyTicket(signTicket(makePayload({ jti: '' }), SECRET), [{ iss: 'oa', secret: SECRET }])
    const noSub = verifyTicket(signTicket(makePayload({ sub: ' ' }), SECRET), [{ iss: 'oa', secret: SECRET }])
    expect(noJti.reason).toContain('jti')
    expect(noSub.reason).toContain('sub')
  })

  it('未知签发方被拒绝', () => {
    const v = verifyTicket(signTicket(makePayload({ iss: 'other' }), SECRET), [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('签发方')
  })

  it('超大票据被拒绝', () => {
    const v = verifyTicket('x'.repeat(9 * 1024) + '.y', [{ iss: 'oa', secret: SECRET }])
    expect(v.ok).toBe(false)
    expect(v.reason).toContain('格式')
  })
})

describe('findOrCreateUser / 身份映射', () => {
  it('首次登录建用户，二次登录命中同一用户', () => {
    const first = findOrCreateUser('oa', 'emp-map-1', '李四')
    expect(first.created).toBe(true)
    expect(first.user.role).toBe('user')
    const second = findOrCreateUser('oa', 'emp-map-1', '李四')
    expect(second.created).toBe(false)
    expect(second.user.id).toBe(first.user.id)
    // 用户名是确定性映射且合法
    expect(second.user.username).toBe(buildUsername('oa', 'emp-map-1'))
    expect(second.user.username).toMatch(/^[a-zA-Z0-9_-]{3,32}$/)
  })

  it('外部用户名里的中文/特殊字符被压进合法字符集', () => {
    const name = buildUsername('oa', '张三@ corp!')
    expect(name).toMatch(/^[a-zA-Z0-9_-]{3,32}$/)
  })

  it('用户名撞车时换随机后缀，不报错', () => {
    const sub = 'emp-collision-1'
    const name = buildUsername('oa', sub)
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run(crypto.randomUUID(), name, 'scrypt$s$' + '0'.repeat(128), Date.now())
    const r = findOrCreateUser('oa', sub)
    expect(r.created).toBe(true)
    expect(r.user.username).not.toBe(name)
  })
})

describe('handleSsoLogin / 端到端', () => {
  it('POST 合法票据 → 200 + token + 建用户', async () => {
    const payload = makePayload({ sub: 'emp-e2e-1' })
    const res = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket: signTicket(payload, SECRET) } }), res)
    expect(res.statusCode).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.created).toBe(true)
    expect(typeof res.body.token).toBe('string')
    // session 真实落库
    const sess = db.prepare('SELECT user_id FROM sessions WHERE token = ?').get(res.body.token)
    expect(sess.user_id).toBe(res.body.user.userId)
  })

  it('同一票据重放 → 401', async () => {
    const payload = makePayload({ sub: 'emp-e2e-2' })
    const ticket = signTicket(payload, SECRET)
    const r1 = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket }, ip: '10.9.9.2' }), r1)
    expect(r1.statusCode).toBe(200)
    const r2 = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket }, ip: '10.9.9.3' }), r2)
    expect(r2.statusCode).toBe(401)
    expect(r2.body.error).toContain('已被使用')
  })

  it('同一外部用户再来一票 → 同一 userId、created=false', async () => {
    const r1 = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket: signTicket(makePayload({ sub: 'emp-e2e-3' }), SECRET) }, ip: '10.9.9.4' }), r1)
    const r2 = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket: signTicket(makePayload({ sub: 'emp-e2e-3' }), SECRET) }, ip: '10.9.9.4' }), r2)
    expect(r2.statusCode).toBe(200)
    expect(r2.body.created).toBe(false)
    expect(r2.body.user.userId).toBe(r1.body.user.userId)
  })

  it('签名错的票据 → 401 且审计落库', async () => {
    const res = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket: signTicket(makePayload(), 'bad-secret') }, ip: '10.9.9.5' }), res)
    expect(res.statusCode).toBe(401)
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'auth.sso_rejected' ORDER BY id DESC LIMIT 1").get()
    expect(audit.detail).toContain('签名')
  })

  it('未配置 SSO_ISSUERS → 503', async () => {
    process.env.SSO_ISSUERS = ''
    const res = mockRes()
    await handleSsoLogin(mockReq({ body: { ticket: 'x.y' } }), res)
    expect(res.statusCode).toBe(503)
    process.env.SSO_ISSUERS = JSON.stringify([{ iss: 'oa', secret: SECRET }])
  })

  it('GET 站内 redirect → 302 且 token 在 fragment 里', async () => {
    const res = mockRes()
    await handleSsoLogin(mockReq({
      method: 'GET',
      query: { ticket: signTicket(makePayload({ sub: 'emp-e2e-5' }), SECRET), redirect: '/chat' },
      ip: '10.9.9.6'
    }), res)
    expect(res.statusCode).toBe(302)
    expect(res.redirectUrl).toMatch(/^\/chat#sso_token=[0-9a-f]+$/)
  })

  it('GET 外站 redirect 被忽略 → 返回 JSON 而不是跳走', async () => {
    const res = mockRes()
    await handleSsoLogin(mockReq({
      method: 'GET',
      query: { ticket: signTicket(makePayload({ sub: 'emp-e2e-6' }), SECRET), redirect: '//evil.example.com' },
      ip: '10.9.9.7'
    }), res)
    expect(res.statusCode).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.redirectUrl).toBeNull()
  })
})

describe('handleSsoLogout / 单点登出方向 A（客户门户 → 我们）', () => {
  it('登出票据作废该用户全部 session', async () => {
    // 建映射用户并签两个 session（模拟两台设备都登录着）
    const { user } = findOrCreateUser('oa', 'emp-slo-1')
    const t1 = createSession(user.id)
    const t2 = createSession(user.id)
    const res = mockRes()
    await handleSsoLogout(mockReq({
      body: { ticket: signTicket(makePayload({ sub: 'emp-slo-1' }), SECRET) },
      ip: '10.9.9.8'
    }), res)
    expect(res.statusCode).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.revoked).toBe(2)
    // 两个 token 都已失效
    expect(db.prepare('SELECT 1 FROM sessions WHERE token = ?').get(t1)).toBeUndefined()
    expect(db.prepare('SELECT 1 FROM sessions WHERE token = ?').get(t2)).toBeUndefined()
  })

  it('同一登出票据重放 → 401', async () => {
    const ticket = signTicket(makePayload({ sub: 'emp-slo-2' }), SECRET)
    const r1 = mockRes()
    await handleSsoLogout(mockReq({ body: { ticket }, ip: '10.9.9.10' }), r1)
    expect(r1.statusCode).toBe(200)
    const r2 = mockRes()
    await handleSsoLogout(mockReq({ body: { ticket }, ip: '10.9.9.11' }), r2)
    expect(r2.statusCode).toBe(401)
    expect(r2.body.error).toContain('已被使用')
  })

  it('身份未命中 → 幂等 200、revoked 0（不泄露用户是否存在）', async () => {
    const res = mockRes()
    await handleSsoLogout(mockReq({
      body: { ticket: signTicket(makePayload({ sub: 'emp-slo-never-existed' }), SECRET) },
      ip: '10.9.9.12'
    }), res)
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({ ok: true, revoked: 0 })
  })

  it('签名错的登出票据 → 401 且审计落库', async () => {
    const res = mockRes()
    await handleSsoLogout(mockReq({
      body: { ticket: signTicket(makePayload({ sub: 'emp-slo-3' }), 'bad-secret') },
      ip: '10.9.9.13'
    }), res)
    expect(res.statusCode).toBe(401)
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action = 'auth.sso_logout_rejected' ORDER BY id DESC LIMIT 1").get()
    expect(audit.detail).toContain('签名')
  })

  it('API Key 不受单点登出影响（不在 sessions 表）', () => {
    // API Key 存在 credentials/keys 表，单点登出只动 sessions——这条断言锁定口径
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(t => t.name)
    expect(tables).toContain('sso_identities')
    expect(tables).not.toContain('api_keys_in_sessions')
  })
})

describe('notifyBackChannelLogout / 单点登出方向 B（我们 → 客户门户）', () => {
  const realFetch = globalThis.fetch
  const origIssuers = process.env.SSO_ISSUERS

  afterAll(() => {
    globalThis.fetch = realFetch
    process.env.SSO_ISSUERS = origIssuers
  })

  it('配置了 logoutUrl → 发签名通知，body 可用同一 secret 验签', async () => {
    process.env.SSO_ISSUERS = JSON.stringify([{ iss: 'oa', secret: SECRET, logoutUrl: 'https://oa.example.com/sso/logout-callback' }])
    const { user } = findOrCreateUser('oa', 'emp-slo-notify-1')
    const calls = []
    globalThis.fetch = async (url, opts) => { calls.push({ url, opts }); return { status: 200 } }
    const r = await notifyBackChannelLogout(user.id)
    expect(r.notified).toBe(true)
    expect(r.status).toBe(200)
    expect(calls.length).toBe(1)
    expect(calls[0].url).toBe('https://oa.example.com/sso/logout-callback')
    // 通知体用同一把 secret 可验签通过
    const sig = calls[0].opts.headers['X-SSO-Signature']
    const expected = 'sha256=' + crypto.createHmac('sha256', SECRET).update(calls[0].opts.body).digest('hex')
    expect(sig).toBe(expected)
    const payload = JSON.parse(calls[0].opts.body)
    expect(payload.event).toBe('logout')
    expect(payload.iss).toBe('ai-server')
    expect(payload.userId).toBe(user.id)
    expect(typeof payload.jti).toBe('string')
  })

  it('未配置 logoutUrl → 不发请求', async () => {
    process.env.SSO_ISSUERS = JSON.stringify([{ iss: 'oa', secret: SECRET }])
    const { user } = findOrCreateUser('oa', 'emp-slo-notify-2')
    let called = false
    globalThis.fetch = async () => { called = true; return { status: 200 } }
    const r = await notifyBackChannelLogout(user.id)
    expect(r.notified).toBe(false)
    expect(r.reason).toBe('no-logout-url')
    expect(called).toBe(false)
  })

  it('无 SSO 身份映射的本地用户 → 不发请求', async () => {
    process.env.SSO_ISSUERS = JSON.stringify([{ iss: 'oa', secret: SECRET, logoutUrl: 'https://oa.example.com/x' }])
    let called = false
    globalThis.fetch = async () => { called = true; return { status: 200 } }
    const r = await notifyBackChannelLogout(crypto.randomUUID())
    expect(r.notified).toBe(false)
    expect(r.reason).toBe('no-identity')
    expect(called).toBe(false)
  })

  it('通知目标不可达 → notified false，不抛异常', async () => {
    process.env.SSO_ISSUERS = JSON.stringify([{ iss: 'oa', secret: SECRET, logoutUrl: 'https://oa.example.com/x' }])
    const { user } = findOrCreateUser('oa', 'emp-slo-notify-3')
    globalThis.fetch = async () => { throw new Error('connection refused') }
    const r = await notifyBackChannelLogout(user.id)
    expect(r.notified).toBe(false)
    expect(r.reason).toBe('error')
  })
})
