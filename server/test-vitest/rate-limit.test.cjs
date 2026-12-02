/* global describe, it, expect, vi, afterEach */
/**
 * rate-limit.js 单测：滑动窗口、429 与 Retry-After、key 隔离、窗口自然滑出。
 * 纯内存中间件，不碰 DB / 网络。
 */
const { createRateLimit } = require('../rate-limit')

function mockRes() {
  return {
    statusCode: 200,
    headers: {},
    body: undefined,
    setHeader(k, v) { this.headers[k] = v; return this },
    status(c) { this.statusCode = c; return this },
    json(b) { this.body = b; return this }
  }
}

function call(mw, key) {
  const req = { user: { userId: key } }
  const res = mockRes()
  let nextCalled = false
  mw(req, res, () => { nextCalled = true })
  return { res, nextCalled }
}

afterEach(() => { vi.useRealTimers() })

describe('rate-limit.js / 滑动窗口', () => {
  it('窗口内未达上限时放行', () => {
    const mw = createRateLimit({ windowMs: 60_000, max: 3, key: r => r.user.userId, name: 'unit' })
    const { res, nextCalled } = call(mw, 'u-pass')
    expect(nextCalled).toBe(true)
    expect(res.statusCode).toBe(200)
  })

  it('达到上限后返回 429 且不再调用 next', () => {
    const mw = createRateLimit({ windowMs: 60_000, max: 2, key: r => r.user.userId, name: 'unit' })
    call(mw, 'u-limit')
    call(mw, 'u-limit')
    const third = call(mw, 'u-limit')
    expect(third.nextCalled).toBe(false)
    expect(third.res.statusCode).toBe(429)
    expect(third.res.body.error).toMatch(/请求过于频繁/)
  })

  it('429 响应带 Retry-After（秒，至少 1）', () => {
    const mw = createRateLimit({ windowMs: 60_000, max: 1, key: r => r.user.userId, name: 'unit' })
    call(mw, 'u-retry')
    const second = call(mw, 'u-retry')
    expect(Number(second.res.headers['Retry-After'])).toBeGreaterThanOrEqual(1)
    expect(Number(second.res.headers['Retry-After'])).toBeLessThanOrEqual(60)
  })

  it('不同 key 的计数互不影响', () => {
    const mw = createRateLimit({ windowMs: 60_000, max: 1, key: r => r.user.userId, name: 'unit' })
    expect(call(mw, 'u-a').nextCalled).toBe(true)
    expect(call(mw, 'u-b').nextCalled).toBe(true)
    expect(call(mw, 'u-a').res.statusCode).toBe(429)
  })

  it('key 函数返回空值时统一落到 unknown，不产生 undefined 键', () => {
    const mw = createRateLimit({ windowMs: 60_000, max: 1, key: () => '', name: 'unit' })
    expect(call(mw, 'x').nextCalled).toBe(true)
    expect(call(mw, 'y').res.statusCode).toBe(429)
  })

  it('窗口滑出后重新放行（真滑动窗口，不是固定桶）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
    const mw = createRateLimit({ windowMs: 1000, max: 1, key: r => r.user.userId, name: 'unit' })
    expect(call(mw, 'u-slide').nextCalled).toBe(true)
    expect(call(mw, 'u-slide').res.statusCode).toBe(429)
    vi.setSystemTime(new Date('2026-12-02T12:00:01.100Z'))
    expect(call(mw, 'u-slide').nextCalled).toBe(true)
  })

  it('max=1 时第二次即拒绝（边界值）', () => {
    const mw = createRateLimit({ windowMs: 60_000, max: 1, key: r => r.user.userId, name: 'unit' })
    expect(call(mw, 'u-one').res.statusCode).toBe(200)
    expect(call(mw, 'u-one').res.statusCode).toBe(429)
  })
})
