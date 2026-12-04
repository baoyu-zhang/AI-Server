/**
 * webhook-store.js —— Webhook 事件通知
 *
 * ===== 为什么要有 Webhook =====
 * 现在所有信息都"坐在网页里等人来看"：run 结束了、审批等你确认了，不刷新页面就不知道。
 * Webhook 把方向反过来——服务端主动 POST 到用户注册的 URL，让外部系统（聊天机器人、
 * 自动化脚本、CI）第一时间拿到事件。API Key + OpenAI 端点解决"别人调我们"，
 * Webhook 解决"我们通知别人"，两条方向补齐才算完整的外部集成能力。
 *
 * ===== 安全设计 =====
 * 1. HMAC 签名头（X-Signature）：接收方用注册时拿到的 secret 对请求体做 HMAC-SHA256，
 *    比对签名头即可确认"这确实是我们发的"——裸 HTTP 谁都能伪造 POST。
 * 2. URL 限制：只允许 http/https，且拒绝指向本机 / 内网 / 保留地址。IP 字面量的
 *    变体写法（IPv4 映射 IPv6、十进制/八进制/十六进制整数、尾点域名、nip.io 类
 *    内网解析域名）逐个实测拦住。残留边界（DNS rebinding / 302 跳转）见
 *    looksLikePrivateHost 的注释——要根治得在投递层解析并钉住 IP，已列 P2。
 * 3. 投递异步化：fire-and-forget 起步，通知绝不能拖慢对话主流程。
 * 4. 重试（v2 新增）：每次投递先落 webhook_deliveries 行（body/签名一次定型、重发同字节），
 *    失败按 1min→5min→30min 退避（±20% 抖动防惊群）重试，最多 WEBHOOK_RETRY_MAX 次；
 *    领取任务用 UPDATE 原子抢占（changes=1 才发），SQLite 单写者天然防并发重复投递。
 *    状态存 SQLite 而不是内存定时器：进程重启后 pending/failed 行自动恢复继续重试。
 *    将来 Phase 1 换 pg 多实例时，轮询 SQL 换 FOR UPDATE SKIP LOCKED 即可，表结构不动。
 *    ⚠️ X-Delivery-Id 从 webhookId 改为 deliveryId（v2 行为变化）：同一投递的每次重试
 *    都带同一个 deliveryId，接收方靠它做幂等去重——重试的语义是"重发同一条通知"。
 */
const crypto = require('node:crypto')
const net = require('node:net') // BlockList：用标准 CIDR 库判定内网网段，不再手写正则逐段比
const db = require('./db')
const { log } = require('./logger')
const { recordAudit } = require('./audit')
const { bus } = require('./event-bus')

/** 支持的事件类型白名单：注册时就校验，防止拼错事件名后永远收不到通知还不自知 */
const EVENTS = ['run.finished', 'approval.pending']

// ===== 重试参数（环境变量可覆盖，测试脚本要能调小） =====
const RETRY_MAX = Number(process.env.WEBHOOK_RETRY_MAX || 5) // 总尝试上限（含首次）
const DELIVERY_TIMEOUT_MS = Number(process.env.WEBHOOK_DELIVERY_TIMEOUT_MS || 5000)
const RETENTION_DAYS = Number(process.env.WEBHOOK_DELIVERY_RETENTION_DAYS || 30) // 投递记录保留天数
// 退避序列：第 n 次失败后等多久重试。默认 1min→5min→30min，超出序列长度按最后一档
const BACKOFF_STEPS_MS = String(process.env.WEBHOOK_RETRY_BACKOFF_STEPS_MS || '60000,300000,1800000')
  .split(',').map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n >= 0)
const RETRY_POLL_INTERVAL_MS = Number(process.env.WEBHOOK_RETRY_POLL_INTERVAL_MS || 30000)

// ============================================================================
// 事件总线订阅：webhook 投递是「领域事件的消费者」，不再是业务代码的直接依赖
//
// 之前 routes/agui.js 在 run 结束/审批挂起时直接调 dispatchWebhook，聊天主链路
// 必须 require 本模块才能发出通知。改成订阅 bus 之后：
//   - 业务侧只 bus.emit('run.finished', { userId, ... })，不认识 webhook；
//   - 本模块在加载时挂上订阅，投递逻辑（查订阅者、签名、fire-and-forget）收在这里；
//   - 再加新的事件出口（审计/运维通知）时，业务代码一行不用动。
//
// 监听器自身的兜底：dispatchWebhook 内部已对每次投递 .catch（见 deliver 调用处），
// 这里再包一层 try/catch，连「参数不对直接抛」这种程序 bug 也隔离在总线里，
// 绝不回传给 emit 方（对话收尾路径）。event-bus 的 emit 本身也做隔离，双保险。
// ============================================================================
for (const event of EVENTS) {
  bus.on(event, (input = {}) => {
    try {
      dispatchWebhook(input.userId, event, input.payload || {})
    } catch (err) {
      console.error(`[webhook] 处理「${event}」事件失败：`, err?.message)
    }
  })
}

db.exec(`
CREATE TABLE IF NOT EXISTS webhooks (
  id          TEXT PRIMARY KEY,           -- 吊销/删除用 id，不暴露 secret
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,  -- 归属用户
  url         TEXT NOT NULL,              -- 接收 POST 的地址
  events      TEXT NOT NULL,              -- 订阅的事件，JSON 数组字符串，如 ["run.finished"]
  secret      TEXT NOT NULL,              -- HMAC 签名密钥：创建时生成，注册方保存，用于校验请求真伪
  created_at  INTEGER NOT NULL,
  disabled_at INTEGER                     -- 软禁用时间；NULL = 启用中
);
CREATE INDEX IF NOT EXISTS idx_webhooks_user ON webhooks(user_id);

-- 投递记录：重试的状态机 + 接收方排查"为什么没收到回调"的依据。
-- body/signature 一次定型：重试重发同一字节、同一签名——接收方按 X-Delivery-Id 幂等去重。
-- 刻意不做 webhooks 的 FK/CASCADE：webhook 删除后投递历史要留着对账（user_id 冗余正是为此）；
-- 引用已删 webhook 的投递由 attemptDelivery 标记终态（'webhook deleted'），不会死循环。
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  delivery_id      TEXT PRIMARY KEY,      -- 每次投递一个 UUID，进 X-Delivery-Id 头
  webhook_id       TEXT NOT NULL,         -- 不加 FK：见上，删除 webhook 不清历史
  user_id          TEXT NOT NULL,         -- 冗余存：归属校验用
  event            TEXT NOT NULL,
  body             TEXT NOT NULL,         -- 定型的请求体 JSON（签名覆盖的就是这些字节）
  signature        TEXT NOT NULL,         -- 对 body 的 HMAC-SHA256 hex，重试不重签
  status           TEXT NOT NULL DEFAULT 'pending',  -- pending/sending/success/failed/exhausted
  attempt          INTEGER NOT NULL DEFAULT 0,       -- 已尝试次数（1 起）
  next_retry_at    INTEGER,               -- failed 时的下次重试时间戳；NULL = 不需要
  last_status_code INTEGER,               -- 最后一次 HTTP 状态码（网络错误为 NULL）
  last_detail      TEXT,                  -- 最后一次结果摘要（HTTP xxx / timeout / error）
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_deliveries_retry ON webhook_deliveries(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_deliveries_webhook ON webhook_deliveries(webhook_id, created_at);
`)

// 内网 / 回环 / 链路本地 / 保留网段黑名单。用 net.BlockList 而不是手写正则：
// CIDR 判定有现成的标准实现，IPv4/IPv6 都归它管，自己拼正则漏一段就是 SSRF。
// 覆盖段：0.0.0.0/8（本机通配）、10/8、127/8（回环）、169.254/16（链路本地/云元数据）、
// 172.16/12、192.168/16（私网）、100.64/10（运营商 CGNAT）、
// ::1（v6 回环）、fc00::/7（v6 唯一本地）、fe80::/10（v6 链路本地）。
// ⚠️ 不能加 ::ffff:0:0/96（IPv4 映射段）：BlockList 检测到这条会把**所有 IPv4 地址**
// 都归一化到映射段，8.8.8.8 也会命中——映射地址本来就由 BlockList 自动归一化成
// IPv4 再比对（实测 ::ffff:127.0.0.1 直接命中 127/8 规则），单独加这段反而放不进任何公网地址。
const BLOCKED_NETS = new net.BlockList()
for (const [network, prefix, type] of [
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6']
]) {
  BLOCKED_NETS.addSubnet(network, prefix, type)
}

/**
 * 把各种 IPv4 字面量变体归一化成点分十进制；不是合法 IPv4 返回 null。
 * 覆盖的变体写法（SSRF 绕过的经典套路，逐个实测过）：
 *   2130706433      —— 32 位十进制整数 = 127.0.0.1
 *   0x7f000001      —— 十六进制整数
 *   017700000001    —— 八进制整数
 *   0x7f.0.0.1      —— 混进制分段
 *   127.1           —— 少段写法（inet_aton 语义：末段是剩余字节的整数）
 */
function normalizeIpv4(host) {
  if (!/^[0-9a-fA-FxX.]+$/.test(host) || host.startsWith('.') || host.endsWith('.')) return null
  const parts = host.split('.')
  if (parts.length > 4 || parts.length === 0) return null
  const nums = parts.map(p => {
    if (p === '') return null
    let v
    if (/^0[xX][0-9a-fA-F]+$/.test(p)) v = parseInt(p, 16)
    else if (/^0[0-7]+$/.test(p)) v = parseInt(p, 8)
    else if (/^\d+$/.test(p)) v = parseInt(p, 10)
    else return null
    if (Number.isNaN(v) || v > 0xffffffff) return null
    return v
  })
  if (nums.some(n => n === null)) return null
  if (parts.length === 4) {
    if (nums.some(n => n > 255)) return null
    return nums.join('.')
  }
  // 少于 4 段：前面每段是一个字节，末段是「剩余所有字节」拼成的整数
  const last = nums.pop()
  const bytes = []
  for (const n of nums) {
    if (n > 255) return null
    bytes.push(n)
  }
  const rest = [(last >>> 24) & 255, (last >>> 16) & 255, (last >>> 8) & 255, last & 255]
  return [...bytes, ...rest].slice(0, 4).join('.')
}

/** 把 :: 压缩写法的 IPv6 展开成完整 8 组十六进制；展开不了返回 null（调用方按拒绝处理） */
function expandIpv6(addr) {
  if (!/^[0-9a-f:]+$/.test(addr) || (addr.match(/::/g) || []).length > 1) return null
  let groups
  const halves = addr.split('::')
  if (halves.length === 2) {
    const head = halves[0] ? halves[0].split(':') : []
    const tail = halves[1] ? halves[1].split(':') : []
    const fill = 8 - head.length - tail.length
    if (fill < 1) return null
    groups = [...head, ...Array(fill).fill('0'), ...tail]
  } else {
    groups = addr.split(':')
    if (groups.length !== 8) return null
  }
  if (groups.some(g => !/^[0-9a-f]{1,4}$/.test(g))) return null
  return groups.map(g => g.padStart(4, '0')).join(':')
}

/**
 * 主机名是否指向本机/内网/保留地址。三道判定，任一命中即拦：
 * ① IP 字面量（含十进制/八进制/十六进制/少段变体）→ 归一化后查 BlockList；
 * ② 点分数字开头的域名（127.0.0.1.nip.io 这类）→ 取前 4 段数字按 IPv4 判定；
 * ③ IPv6 字面量（含 ::ffff: IPv4 映射，映射成 v4 或 v6 都要查）。
 * 识别不了的 IPv6 一律拒绝（fail closed）：拦错了顶多让用户换个写法，
 * 放错了就是让服务端替用户打内网。
 *
 * 已知边界（残留风险，不是本函数能闭环的）：走 DNS 解析的域名（rebind.example.com
 * 每次解析结果不同）要靠「投递前解析并钉住 IP」才能彻底防，那是投递层的改造
 * （P2 已立项）；302 跳转同理，fetch 不跟跳才是根治。本函数拦的是「一眼就能看穿」的绕过。
 */
function looksLikePrivateHost(host) {
  // ① 各类 IPv4 字面量
  const v4 = normalizeIpv4(host)
  if (v4 && BLOCKED_NETS.check(v4, 'ipv4')) return true
  // ② 点分数字开头的域名：前 4 段是合法 IPv4 且命中黑名单 → 拦（nip.io 类内网解析域名）
  const dotted = host.match(/^((?:\d{1,3}\.){3}\d{1,3})\./)
  if (dotted && BLOCKED_NETS.check(dotted[1], 'ipv4')) return true
  // ③ IPv6 字面量
  if (host.includes(':')) {
    const lower = host.toLowerCase()
    // ::ffff:127.0.0.1（点分尾段）
    const mappedV4 = lower.match(/^::ffff:(?:0+:)?(\d{1,3}(?:\.\d{1,3}){3})$/)
    if (mappedV4) return BLOCKED_NETS.check(mappedV4[1], 'ipv4')
    // ::ffff:7f00:1（十六进制尾段）：末 32 位转回 IPv4 再查
    const mappedHex = lower.match(/^::ffff:([0-9a-f]{1,4}(?::[0-9a-f]{1,4}){1,3})$/)
    if (mappedHex) {
      const nums = mappedHex[1].split(':').map(g => parseInt(g, 16))
      while (nums.length < 2) nums.unshift(0)
      const hi = nums[nums.length - 2]
      const lo = nums[nums.length - 1]
      return BLOCKED_NETS.check([(hi >> 8) & 255, hi & 255, (lo >> 8) & 255, lo & 255].join('.'), 'ipv4')
    }
    const expanded = expandIpv6(lower)
    if (expanded) return BLOCKED_NETS.check(expanded, 'ipv6')
    return true // 展开不了的 IPv6 → fail closed
  }
  return false
}

/** URL 合法性：协议必须是 http/https，主机名不能指向本机 / 内网 / 保留地址（防 SSRF） */
function assertSafeUrl(raw) {
  let url
  try {
    url = new URL(String(raw))
  } catch {
    throw new Error('URL 格式不合法')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('只支持 http/https 地址')
  }
  // 尾点归一化：DNS 语义里 "localhost." 与 "localhost" 等价，不剥尾点就漏拦；
  // IPv6 字面量的方括号剥掉，交给 looksLikePrivateHost 统一处理。
  const host = url.hostname.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')
  if (!host) throw new Error('URL 缺少主机名')
  const blocked =
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    // 保留 TLD：.local（mDNS）、.internal（内网域名，metadata.google.internal 就在这里）、
    // .home.arpa（RFC 8375 家庭内网）；这些后缀在公网 DNS 不可解析，指向它们必是内网意图
    /\.(local|internal|home\.arpa)$/.test(host) ||
    looksLikePrivateHost(host)
  // 测试后门：E2E 要在本机起接收服务验签名，生产环境绝不设置这个变量。
  // 放环境变量而不是参数：绕过点越少越好，env 是显式声明、启动时可见的
  if (blocked && process.env.WEBHOOK_ALLOW_PRIVATE !== '1') {
    throw new Error('不允许指向本机或内网地址')
  }
  return url.toString()
}

/** 注册 webhook：secret 生成一次返回，之后查不到明文也不需要——它是给接收方校验用的 */
function addWebhook(userId, url, events) {
  const safeUrl = assertSafeUrl(url)
  // events 过滤到白名单内，空数组也允许（等于订阅全部？不——空就是空，明确比隐式全订安全）
  const validEvents = (Array.isArray(events) ? events : []).filter(e => EVENTS.includes(e))
  if (!validEvents.length) throw new Error(`events 必须包含至少一个：${EVENTS.join(' / ')}`)
  const record = {
    id: crypto.randomUUID(),
    url: safeUrl,
    events: validEvents,
    secret: crypto.randomBytes(24).toString('hex'), // 192 位熵，猜测不出，专用于 HMAC
    createdAt: Date.now()
  }
  db.prepare(`
    INSERT INTO webhooks (id, user_id, url, events, secret, created_at, disabled_at)
    VALUES (?, ?, ?, ?, ?, ?, NULL)
  `).run(record.id, userId, record.url, JSON.stringify(record.events), record.secret, record.createdAt)
  // secret 只在创建响应里出现一次；丢了只能删掉重建
  return { id: record.id, url: record.url, events: record.events, secret: record.secret }
}

/** 某用户的 webhook 列表（脱敏：不含 secret——签名校验只需要接收方持有 secret） */
function listWebhooks(userId) {
  return db.prepare(`
    SELECT id, url, events, created_at AS createdAt, disabled_at AS disabledAt
    FROM webhooks WHERE user_id = ? ORDER BY created_at DESC
  `).all(userId)
}

/** 删除（硬删：webhook 不像 key 那样需要审计"最后一次使用"，删了就删了） */
function deleteWebhook(userId, webhookId) {
  const result = db.prepare('DELETE FROM webhooks WHERE id = ? AND user_id = ?').run(webhookId, userId)
  return result.changes > 0
}

/**
 * 向某用户的 webhook 投递事件。
 * fire-and-forget：调用方不 await（用 .catch 兜住），通知挂了不影响主流程。
 * v2：先把投递落 webhook_deliveries 行（body/签名一次定型），再异步 attemptDelivery；
 * 失败进入退避重试，接收方按 X-Delivery-Id 幂等去重。
 * @param {string} userId 只投给这个用户注册的 webhook
 * @param {string} event 事件名（如 run.finished）
 * @param {object} payload 事件数据，JSON 序列化后既做请求体也做签名输入
 */
function dispatchWebhook(userId, event, payload) {
  // 查出该用户订阅了这个事件且未禁用的所有 webhook
  const rows = db.prepare('SELECT id, user_id, url, secret, events FROM webhooks WHERE user_id = ? AND disabled_at IS NULL').all(userId)
    .filter(row => { try { return JSON.parse(row.events).includes(event) } catch { return false } })
  for (const row of rows) {
    try {
      enqueueDelivery(row, event, payload)
    } catch (err) {
      // 这里实际踩过：投递链路里引用了没传进来的变量，通知一触发服务就整体崩溃——
      // 任何异常都必须隔离在总线监听器内，绝不回传给 emit 方（对话收尾路径）
      console.error('[webhook] 入队异常', { webhookId: row.id, err: err?.message })
    }
  }
}

/**
 * 入队：body/签名在此一次定型（签名覆盖"实际发送的字节"），落 delivery 行后立刻尝试首次投递。
 * 重试重发同一字节、同一签名——对收方而言每次重试都是"同一条通知"（X-Delivery-Id 相同）。
 */
function enqueueDelivery(row, event, payload) {
  const body = JSON.stringify({ event, payload, timestamp: Date.now() })
  const signature = crypto.createHmac('sha256', row.secret).update(body).digest('hex')
  const deliveryId = crypto.randomUUID()
  const now = Date.now()
  db.prepare(`INSERT INTO webhook_deliveries
    (delivery_id, webhook_id, user_id, event, body, signature, status, attempt, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`)
    .run(deliveryId, row.id, row.user_id ?? row.userId, event, body, signature, now, now)
  void attemptDelivery(deliveryId).catch(err => {
    console.error('[webhook] 投递异常', { deliveryId, err: err?.message })
  })
  return deliveryId
}

/** 退避延迟：第 n 次失败（attempt=n）后的等待毫秒数，±20% 抖动防同一秒全部重打 */
function backoffDelayMs(attempt) {
  const step = BACKOFF_STEPS_MS[Math.min(attempt - 1, BACKOFF_STEPS_MS.length - 1)] || 60000
  return Math.round(step * (0.8 + Math.random() * 0.4)) // 0.8x ~ 1.2x
}

/**
 * 单次投递尝试（含状态机流转）。
 * 原子抢占：UPDATE ... WHERE status IN ('pending','failed') 只有 changes=1 的那个调用者
 * 才真正发请求——首轮触发和重试循环可能同时捡起同一行，SQLite 单写者串行化保证只有一个赢。
 */
async function attemptDelivery(deliveryId) {
  const claimed = db.prepare(`
    UPDATE webhook_deliveries SET status = 'sending', attempt = attempt + 1, updated_at = ?
    WHERE delivery_id = ? AND status IN ('pending', 'failed')
  `).run(Date.now(), deliveryId)
  if (!claimed.changes) return null // 已被别的调用者领走，或已是终态

  const d = db.prepare('SELECT * FROM webhook_deliveries WHERE delivery_id = ?').get(deliveryId)
  if (!d) return null
  const hook = db.prepare('SELECT url FROM webhooks WHERE id = ?').get(d.webhook_id)
  const url = hook?.url
  const startedAt = Date.now()
  let ok = false
  let statusCode = null
  let detail = ''
  if (!url) {
    // webhook 已被删除：引用行还在（user_id 冗余正是为此）——标记 exhausted，不再重试
    detail = 'webhook deleted'
  } else {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), DELIVERY_TIMEOUT_MS)
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Event': d.event,                       // 接收方路由事件用
          'X-Signature': `sha256=${d.signature}`,   // GitHub webhook 同款格式，接收方按此校验
          'X-Delivery-Id': deliveryId               // v2 起为 deliveryId：接收方幂等去重的依据
        },
        body: d.body, // 重发定型的同一字节，不重签
        signal: controller.signal
      })
      ok = res.ok
      statusCode = res.status
      detail = `HTTP ${res.status}`
    } catch (err) {
      detail = err?.name === 'AbortError' ? `timeout(${DELIVERY_TIMEOUT_MS}ms)` : (err?.message || 'network error')
    } finally {
      clearTimeout(timer) // 定时器必须清：不清会拖着事件循环不放，进程退不掉
    }
  }

  const done = ok || detail === 'webhook deleted'
  if (done) {
    db.prepare(`UPDATE webhook_deliveries
      SET status = 'success', last_status_code = ?, last_detail = ?, next_retry_at = NULL, updated_at = ?
      WHERE delivery_id = ?`).run(statusCode, detail, Date.now(), deliveryId)
  } else if (d.attempt >= RETRY_MAX) {
    db.prepare(`UPDATE webhook_deliveries
      SET status = 'exhausted', last_status_code = ?, last_detail = ?, next_retry_at = NULL, updated_at = ?
      WHERE delivery_id = ?`).run(statusCode, detail, Date.now(), deliveryId)
    log.warn?.('[webhook] 重试次数用尽', { deliveryId, attempt: d.attempt, detail })
  } else {
    const waitMs = backoffDelayMs(d.attempt)
    db.prepare(`UPDATE webhook_deliveries
      SET status = 'failed', last_status_code = ?, last_detail = ?, next_retry_at = ?, updated_at = ?
      WHERE delivery_id = ?`).run(statusCode, detail, Date.now() + waitMs, Date.now(), deliveryId)
  }
  recordAudit({
    userId: d.user_id,
    action: 'webhook.deliver',
    target: (url || '').slice(0, 120),
    detail: { event: d.event, deliveryId, attempt: d.attempt, ok, detail, ms: Date.now() - startedAt }
  })
  return { ok, detail }
}

/**
 * 重试轮询：每 30 秒扫一遍到期的 failed 行（含进程重启前的遗留——状态在 SQLite，
 * 重启不丢任务）。每轮顺手清理过期投递记录，表不会无限膨胀。
 * 挂在 bootstrap.startBackgroundJobs()，listen 之后才启动。
 */
function startWebhookRetryLoop() {
  const tick = () => {
    try {
      const now = Date.now()
      const due = db.prepare(`
        SELECT delivery_id FROM webhook_deliveries
        WHERE status = 'failed' AND next_retry_at IS NOT NULL AND next_retry_at <= ?
        LIMIT 20
      `).all(now)
      for (const row of due) {
        void attemptDelivery(row.delivery_id).catch(err => {
          console.error('[webhook] 重试异常', { deliveryId: row.delivery_id, err: err?.message })
        })
      }
      if (due.length) log.info?.('[webhook] 本轮重试', { count: due.length })
      // 保留期清理：终态行超过保留天数就删，表不膨胀
      db.prepare('DELETE FROM webhook_deliveries WHERE created_at < ?').run(now - RETENTION_DAYS * 24 * 3600 * 1000)
    } catch (err) {
      console.error('[webhook] 重试轮询异常', err?.message)
    }
  }
  tick() // 启动先跑一轮：把重启期间过期的任务立刻捡起来
  const timer = setInterval(tick, RETRY_POLL_INTERVAL_MS)
  timer.unref?.() // 不阻止进程自然退出
  return timer
}

/**
 * 某用户某 webhook 的投递历史（归属校验：webhook_id 必须属于该用户，否则空）。
 * 接收方排查"为什么没收到回调"从猜变成查。
 */
function listDeliveries(userId, webhookId, limit = 20) {
  const hook = db.prepare('SELECT id FROM webhooks WHERE id = ? AND user_id = ?').get(webhookId, userId)
  if (!hook) return null // 不区分"不存在"和"不是你的"，与 threads 归属校验同口径
  return db.prepare(`
    SELECT delivery_id AS deliveryId, event, status, attempt,
           last_status_code AS statusCode, last_detail AS detail,
           next_retry_at AS nextRetryAt, created_at AS createdAt, updated_at AS updatedAt
    FROM webhook_deliveries WHERE webhook_id = ?
    ORDER BY created_at DESC LIMIT ?
  `).all(webhookId, Math.min(Number(limit) || 20, 100))
}

module.exports = {
  EVENTS, addWebhook, listWebhooks, deleteWebhook, dispatchWebhook,
  startWebhookRetryLoop, listDeliveries,
  // 以下导出仅供单测
  attemptDelivery, enqueueDelivery, backoffDelayMs
}
