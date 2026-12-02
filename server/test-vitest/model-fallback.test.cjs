/* global describe, it, expect, vi */
/**
 * model-fallback.js 单测：哪些错误值得换模型、降级只重试一次、失败抛原始错误。
 * 全部用 mock doStream / getModel，不发起真实模型请求。
 */
const { isRetryableError, createFallbackMiddleware } = require('../model-fallback')

describe('model-fallback.js / 错误分类', () => {
  it('5xx 与 429 可重试', () => {
    for (const status of [408, 409, 425, 429, 500, 502, 503, 504, 529]) {
      expect(isRetryableError({ statusCode: status, message: 'boom' })).toBe(true)
    }
  })

  it('401 / 403 凭证错误不可重试（换模型也一样失败）', () => {
    expect(isRetryableError({ statusCode: 401, message: 'bad key' })).toBe(false)
    expect(isRetryableError({ status: 403, message: 'forbidden' })).toBe(false)
  })

  it('400 只有模型名不支持那一种可重试', () => {
    expect(isRetryableError({ statusCode: 400, message: 'The supported model names are...' })).toBe(true)
    expect(isRetryableError({ statusCode: 400, message: 'invalid temperature' })).toBe(false)
  })

  it('网络层错误码可重试', () => {
    for (const code of ['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN']) {
      expect(isRetryableError({ code, message: 'network' })).toBe(true)
    }
  })

  it('空错误与明确参数错误不可重试', () => {
    expect(isRetryableError(null)).toBe(false)
    expect(isRetryableError({ message: 'validation failed' })).toBe(false)
    expect(isRetryableError({})).toBe(false)
  })
})

describe('model-fallback.js / 中间件行为', () => {
  it('主模型成功时直接返回，不调用备用工厂', async () => {
    const getModel = vi.fn()
    const onFallback = vi.fn()
    const mw = createFallbackMiddleware({ primaryId: 'chat', fallbackId: 'reasoner', getModel, onFallback })
    const doStream = vi.fn().mockResolvedValue({ ok: 'primary' })
    const result = await mw.wrapStream({ doStream, params: { messages: [] } })
    expect(result).toEqual({ ok: 'primary' })
    expect(getModel).not.toHaveBeenCalled()
    expect(onFallback).not.toHaveBeenCalled()
  })

  it('主模型 503 时降级一次并回调', async () => {
    const backup = { doStream: vi.fn().mockResolvedValue({ ok: 'backup' }) }
    const getModel = vi.fn().mockReturnValue(backup)
    const onFallback = vi.fn()
    const mw = createFallbackMiddleware({ primaryId: 'chat', fallbackId: 'reasoner', getModel, onFallback })
    const doStream = vi.fn().mockRejectedValue({ statusCode: 503, message: 'overloaded' })
    const result = await mw.wrapStream({ doStream, params: { messages: [] } })
    expect(result).toEqual({ ok: 'backup' })
    expect(getModel).toHaveBeenCalledTimes(1)
    expect(onFallback).toHaveBeenCalledWith(expect.objectContaining({ from: 'chat', to: 'reasoner' }))
  })

  it('备用也失败时抛原始错误（不是备用错误）', async () => {
    const original = { statusCode: 503, message: 'original-root-cause' }
    const backup = { doStream: vi.fn().mockRejectedValue(new Error('backup also broke')) }
    const mw = createFallbackMiddleware({
      primaryId: 'chat', fallbackId: 'reasoner', getModel: () => backup
    })
    const doStream = vi.fn().mockRejectedValue(original)
    await expect(mw.wrapStream({ doStream, params: {} })).rejects.toBe(original)
  })

  it('没有备用 id 或主备相同时不重试', async () => {
    const doStream = vi.fn().mockRejectedValue({ statusCode: 500, message: 'boom' })
    const forNoFallback = createFallbackMiddleware({ primaryId: 'chat', getModel: () => { throw new Error('should not call') } })
    await expect(forNoFallback.wrapStream({ doStream, params: {} })).rejects.toMatchObject({ statusCode: 500 })
    const forSame = createFallbackMiddleware({ primaryId: 'chat', fallbackId: 'chat', getModel: () => { throw new Error('should not call') } })
    await expect(forSame.wrapStream({ doStream, params: {} })).rejects.toMatchObject({ statusCode: 500 })
  })

  it('wrapGenerate 走同一套降级判定', async () => {
    const backup = { doGenerate: vi.fn().mockResolvedValue({ text: 'backup' }) }
    const mw = createFallbackMiddleware({ primaryId: 'chat', fallbackId: 'reasoner', getModel: () => backup })
    const doGenerate = vi.fn().mockRejectedValue({ statusCode: 429, message: 'rate limited' })
    expect(await mw.wrapGenerate({ doGenerate, params: {} })).toEqual({ text: 'backup' })
  })
})
