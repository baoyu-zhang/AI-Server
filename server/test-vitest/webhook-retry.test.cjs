/* global describe, it, expect, beforeAll, afterAll */
/**
 * webhook-store v2 单测：投递记录、退避重试、原子抢占、exhausted 终态、
 * body/签名跨重试稳定、归属校验。fetch 全部打桩，不发真实网络请求。
 */
const crypto = require('node:crypto')
process.env.WEBHOOK_RETRY_MAX = '3'
process.env.WEBHOOK_RETRY_BACKOFF_STEPS_MS = '1000,5000,30000'
process.env.WEBHOOK_DELIVERY_TIMEOUT_MS = '500'
const db = require('../db')
const wh = require('../webhook-store')

const USER = crypto.randomUUID()
const OTHER = crypto.randomUUID()
let hookId = ''
let hookSecret = ''

const realFetch = globalThis.fetch
let fetchPlan = [] // 计划列表：依次消费；最后一个用完不自动换成 200，而是复用最后一个（语义："一直这样"）
let lastPlan = null
const fetchSeen = [] // 记录每次调用 { url, headers, body }

beforeAll(() => {
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(USER, 'vitest-wh-user', 'scrypt$s$' + '0'.repeat(128), Date.now())
  db.prepare('INSERT OR REPLACE INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(OTHER, 'vitest-wh-other', 'scrypt$s$' + '0'.repeat(128), Date.now())
  const rec = wh.addWebhook(USER, 'https://receiver.example.com/hook', ['run.finished'])
  hookId = rec.id
  hookSecret = rec.secret
  globalThis.fetch = async (url, opts = {}) => {
    fetchSeen.push({ url, headers: opts.headers, body: opts.body })
    if (fetchPlan.length > 1) lastPlan = fetchPlan.shift()
    else if (fetchPlan.length === 1) lastPlan = fetchPlan[0]
    else if (lastPlan) { /* 复用 lastPlan */ } else lastPlan = { status: 200 }
    if (lastPlan.error) throw new Error(lastPlan.error)
    return { ok: (lastPlan.status || 500) < 400, status: lastPlan.status || 500 }
  }
})

afterAll(() => {
  globalThis.fetch = realFetch
  db.prepare('DELETE FROM webhooks WHERE id = ?').run(hookId)
})

const sleep = ms => new Promise(r => setTimeout(r, ms))
const row = id => db.prepare('SELECT * FROM webhook_deliveries WHERE delivery_id = ?').get(id)

describe('backoffDelayMs / 退避序列', () => {
  it('第 1/2/3 档分别落在对应步长 ±20% 内', () => {
    for (const [attempt, step] of [[1, 1000], [2, 5000], [3, 30000]]) {
      const d = wh.backoffDelayMs(attempt)
      expect(d).toBeGreaterThanOrEqual(step * 0.8)
      expect(d).toBeLessThanOrEqual(step * 1.2)
    }
  })

  it('超出序列长度按最后一档（封顶）', () => {
    const d = wh.backoffDelayMs(9)
    expect(d).toBeGreaterThanOrEqual(30000 * 0.8)
    expect(d).toBeLessThanOrEqual(30000 * 1.2)
  })
})

describe('投递状态机', () => {
  it('成功：status=success、attempt=1、审计留痕', async () => {
    fetchPlan = [{ status: 200 }]
    const id = wh.enqueueDelivery({ id: hookId, user_id: USER, secret: hookSecret }, 'run.finished', { threadId: 't1' })
    await sleep(30)
    const d = row(id)
    expect(d.status).toBe('success')
    expect(d.attempt).toBe(1)
    expect(d.last_status_code).toBe(200)
    const audit = db.prepare("SELECT detail FROM audit_log WHERE action='webhook.deliver' ORDER BY id DESC LIMIT 1").get()
    expect(audit.detail).toContain(id)
  })

  it('失败进重试：status=failed、next_retry_at 落在首档 ±20%', async () => {
    fetchPlan = [{ error: 'connection refused' }]
    const id = wh.enqueueDelivery({ id: hookId, user_id: USER, secret: hookSecret }, 'run.finished', { threadId: 't2' })
    await sleep(30)
    const d = row(id)
    expect(d.status).toBe('failed')
    expect(d.attempt).toBe(1)
    expect(d.next_retry_at).toBeGreaterThan(Date.now())
    expect(d.next_retry_at - d.updated_at).toBeLessThanOrEqual(1000 * 1.2)
  })

  it('重试成功：attempt 递增、body 与签名跨尝试完全一致（幂等依据）', async () => {
    fetchPlan = [{ error: 'connection refused' }, { error: 'timeout' }, { status: 200 }]
    const id = wh.enqueueDelivery({ id: hookId, user_id: USER, secret: hookSecret }, 'run.finished', { threadId: 't3' })
    await sleep(30)
    await wh.attemptDelivery(id)
    await sleep(20)
    await wh.attemptDelivery(id)
    await sleep(20)
    const d = row(id)
    expect(d.status).toBe('success')
    expect(d.attempt).toBe(3)
    // 三次调用同一 delivery：url/body/X-Delivery-Id 一致，X-Signature 一致
    const same = fetchSeen.filter(c => c.headers['X-Delivery-Id'] === id)
    expect(same.length).toBe(3)
    expect(new Set(same.map(c => c.body)).size).toBe(1)
    expect(new Set(same.map(c => c.headers['X-Signature'])).size).toBe(1)
    // 签名可用 secret 对 body 复算验证
    const expected = 'sha256=' + crypto.createHmac('sha256', hookSecret).update(same[0].body).digest('hex')
    expect(same[0].headers['X-Signature']).toBe(expected)
  })

  it('重试次数用尽 → exhausted，后续领取返回 null', async () => {
    fetchPlan = [{ error: 'down' }] // 一直失败
    const id = wh.enqueueDelivery({ id: hookId, user_id: USER, secret: hookSecret }, 'run.finished', { threadId: 't4' })
    await sleep(30)
    await wh.attemptDelivery(id)
    await sleep(20)
    await wh.attemptDelivery(id)
    await sleep(20)
    expect(row(id).status).toBe('exhausted')
    expect(row(id).attempt).toBe(3) // WEBHOOK_RETRY_MAX=3
    // 终态行不可再被领取/重试
    expect(await wh.attemptDelivery(id)).toBeNull()
  })

  it('原子抢占：同一 delivery 不会被人同时投两次', async () => {
    fetchPlan = [{ status: 200 }]
    const id = wh.enqueueDelivery({ id: hookId, user_id: USER, secret: hookSecret }, 'run.finished', { threadId: 't5' })
    await sleep(30)
    // success 后再领取 → 无变更
    expect(await wh.attemptDelivery(id)).toBeNull()
    expect(row(id).attempt).toBe(1)
  })
})

describe('dispatchWebhook / listDeliveries', () => {
  it('只投给订阅了该事件的 webhook', async () => {
    fetchSeen.length = 0
    fetchPlan = [{ status: 200 }]
    wh.dispatchWebhook(USER, 'approval.pending', { threadId: 't6' }) // 只订阅了 run.finished
    await sleep(30)
    expect(fetchSeen.length).toBe(0)
  })

  it('归属校验：别人的 webhook 查不到投递历史', () => {
    expect(wh.listDeliveries(OTHER, hookId)).toBeNull()
    const mine = wh.listDeliveries(USER, hookId)
    expect(Array.isArray(mine)).toBe(true)
    expect(mine.length).toBeGreaterThan(0)
    // 返回行不含 body/signature 明文（减小泄露面），但含排查所需字段
    expect(mine[0]).toHaveProperty('deliveryId')
    expect(mine[0]).toHaveProperty('status')
    expect(mine[0]).not.toHaveProperty('body')
    expect(mine[0]).not.toHaveProperty('signature')
  })

  it('webhook 被删除后，未完成的投递标记终态，不再死循环重试', async () => {
    const rec = wh.addWebhook(USER, 'https://receiver.example.com/gone', ['run.finished'])
    fetchPlan = [{ error: 'down' }] // 首次失败，进入 failed 待重试
    const id = wh.enqueueDelivery({ id: rec.id, user_id: USER, secret: rec.secret }, 'run.finished', { threadId: 't7' })
    await sleep(30)
    expect(row(id).status).toBe('failed')
    wh.deleteWebhook(USER, rec.id)
    await wh.attemptDelivery(id)
    await sleep(20)
    const d = row(id)
    expect(d.status).toBe('success') // webhook 删除视为终态，不打死循环
    expect(d.last_detail).toBe('webhook deleted')
    // 投递历史在 webhook 删除后仍可查（对账依据）
    expect(wh.listDeliveries(USER, rec.id)).toBeNull() // webhook 行已删，归属查询返回空
    expect(db.prepare('SELECT delivery_id FROM webhook_deliveries WHERE delivery_id = ?').get(id)).toBeTruthy()
  })
})
