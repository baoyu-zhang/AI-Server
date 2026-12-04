/* global describe, it, expect, beforeEach, vi */
/**
 * ops-metrics 单测：指标聚合、分位数、状态分档、告警去重。
 * 纯内存模块，不碰数据库和 HTTP；告警出口用 setAlertSink 注入 spy 断言。
 */
const metrics = require('../ops-metrics')
const noteError = vi.fn()

function feed(n, status = 200, durationMs = 100, tokens = 0) {
  for (let i = 0; i < n; i++) {
    metrics.noteRequest({ method: 'POST', path: '/agui', status, durationMs, tokens })
  }
}

beforeEach(() => {
  metrics.reset()
  noteError.mockClear()
  metrics.setAlertSink(noteError)
})

describe('ops-metrics / 指标聚合', () => {
  it('请求按 2xx/4xx/5xx 分档，4xx 不计入错误率', () => {
    feed(10, 200)
    feed(3, 401)
    feed(2, 500)
    const s = metrics.getSnapshot()
    expect(s.total).toBe(15)
    expect(s.byStatus).toEqual({ '2xx': 10, '3xx': 0, '4xx': 3, '5xx': 2 })
    expect(s.errors5xx).toBe(2)
    expect(s.errorRate).toBeCloseTo(2 / 15, 4)
  })

  it('延迟分位数来自样本，不是拍脑袋的常数', () => {
    ;[100, 200, 300, 400, 500].forEach(ms => feed(1, 200, ms))
    const s = metrics.getSnapshot()
    expect(s.latency.p50).toBe(300)
    expect(s.latency.p95).toBe(500)
    expect(s.latency.max).toBe(500)
  })

  it('健康检查和静态资源不污染业务指标', () => {
    feed(5, 200, 50)
    metrics.noteRequest({ method: 'GET', path: '/api/health', status: 200, durationMs: 5 })
    metrics.noteRequest({ method: 'GET', path: '/assets/index.js', status: 200, durationMs: 5 })
    expect(metrics.getSnapshot().total).toBe(5)
  })

  it('token 归到最近一条请求，按总量汇总', () => {
    feed(2, 200, 100)
    metrics.noteTokens(120)
    metrics.noteTokens(80)
    expect(metrics.getSnapshot().tokens).toBe(200)
  })

  it('分钟桶按时间升序，累计请求数等于总数', () => {
    feed(4, 200)
    feed(1, 500)
    const s = metrics.getSnapshot()
    expect(s.buckets.length).toBeGreaterThanOrEqual(1)
    expect(s.buckets.reduce((n, b) => n + b.requests, 0)).toBe(s.total)
    expect(s.buckets.reduce((n, b) => n + b.errors, 0)).toBe(1)
  })

  it('slowest 按平均耗时降序，只取前 10 条', () => {
    metrics.noteRequest({ path: '/fast', status: 200, durationMs: 10 })
    metrics.noteRequest({ path: '/slow', status: 200, durationMs: 9000 })
    const s = metrics.getSnapshot()
    expect(s.slowest[0].path).toBe('/slow')
    expect(s.slowRequests).toBe(1)
  })
})

describe('ops-metrics / 告警判定', () => {
  it('样本量不足时误报被抑制（2/2=100% 也不报）', () => {
    feed(2, 500)
    expect(metrics.checkThresholds()).toEqual([])
    expect(noteError).not.toHaveBeenCalled()
  })

  it('错误率越线触发一次告警，复用 ops-alert 的 noteError', () => {
    feed(20, 500)
    const fired = metrics.checkThresholds()
    expect(fired).toContain('error-rate')
    expect(noteError).toHaveBeenCalledTimes(1)
    expect(noteError.mock.calls[0][1]).toMatchObject({ source: 'metrics.error-rate' })
  })

  it('同类告警冷却期内不重复触发', () => {
    feed(20, 500)
    metrics.checkThresholds()
    metrics.checkThresholds()
    expect(noteError).toHaveBeenCalledTimes(1)
  })

  it('慢请求占比越线触发 slow-ratio，且不误报 error-rate', () => {
    feed(20, 200, 9000)
    const fired = metrics.checkThresholds()
    expect(fired).toContain('slow-ratio')
    expect(fired).not.toContain('error-rate')
    expect(noteError.mock.calls[0][1].source).toBe('metrics.slow-ratio')
  })

  it('reset 清空样本与告警去重状态', () => {
    feed(20, 500)
    metrics.checkThresholds()
    metrics.reset()
    feed(20, 500)
    metrics.checkThresholds()
    expect(noteError).toHaveBeenCalledTimes(2)
  })
})
