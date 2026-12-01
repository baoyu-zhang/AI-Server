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
 * 3. 投递 fire-and-forget + 5 秒超时：通知是"锦上添花"，绝不能拖慢对话主流程；
 *    失败只写审计不重试（要可靠投递得上消息队列，那是另一个量级的复杂度，明确不做）。
 */
const crypto = require('node:crypto')
const net = require('node:net') // BlockList：用标准 CIDR 库判定内网网段，不再手写正则逐段比
const db = require('./db')
const { recordAudit } = require('./audit')
const { bus } = require('./event-bus')

/** 支持的事件类型白名单：注册时就校验，防止拼错事件名后永远收不到通知还不自知 */
const EVENTS = ['run.finished', 'approval.pending']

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
 * @param {string} userId 只投给这个用户注册的 webhook
 * @param {string} event 事件名（如 run.finished）
 * @param {object} payload 事件数据，JSON 序列化后既做请求体也做签名输入
 */
function dispatchWebhook(userId, event, payload) {
  // 查出该用户订阅了这个事件且未禁用的所有 webhook
  const rows = db.prepare('SELECT id, url, secret, events FROM webhooks WHERE user_id = ? AND disabled_at IS NULL').all(userId)
    .filter(row => { try { return JSON.parse(row.events).includes(event) } catch { return false } })
  for (const row of rows) {
    // 投递本身异步执行：不等结果，失败只落审计。
    // 末尾 .catch 必须挂：这是 void 触发的独立 Promise，里面任何异常（包括程序 bug 抛的
    // ReferenceError）都不会有人接——Node 默认会因 unhandledRejection 直接退出整个进程。
    // 这里实际踩过：deliver 里引用了没传进来的变量，通知一触发服务就整体崩溃。
    void deliver(row.id, row.url, row.secret, event, payload, userId).catch(err => {
      console.error('[webhook] 投递异常', { webhookId: row.id, err: err?.message })
    })
  }
}

/**
 * 单次投递：5 秒超时，HMAC 签名头 + 事件名头，结果写审计（成功失败都留痕）。
 * @param {string} webhookId webhook 的 id（进 X-Delivery-Id 头，接收方可定位是哪条）
 * @param {string} url 接收地址
 * @param {string} secret HMAC 签名密钥
 * @param {string} event 事件名
 * @param {object} payload 事件数据
 * @param {string} userId 归属用户（审计记录用）
 */
async function deliver(webhookId, url, secret, event, payload, userId) {
  // body 先定死再签名：签名必须覆盖"实际发送的字节"，先发后签会出现体和签名不一致
  const body = JSON.stringify({ event, payload, timestamp: Date.now() })
  const signature = crypto.createHmac('sha256', secret).update(body).digest('hex')
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 5000) // 5 秒拿不到响应就放弃
  const startedAt = Date.now()
  let ok = false
  let detail = ''
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Event': event,                          // 接收方路由事件用
        'X-Signature': `sha256=${signature}`,      // GitHub webhook 同款格式，接收方按此校验
        'X-Delivery-Id': webhookId                 // 接收方排查"是哪条 webhook 发的"
      },
      body,
      signal: controller.signal
    })
    ok = res.ok
    detail = `HTTP ${res.status}`
  } catch (err) {
    detail = err?.name === 'AbortError' ? 'timeout(5s)' : (err?.message || 'network error')
  } finally {
    clearTimeout(timer) // 定时器必须清：不清会拖着事件循环不放，进程退不掉
  }
  recordAudit({
    userId,
    action: 'webhook.deliver',
    target: url.slice(0, 120), // URL 截断：审计字段别被超长 URL 撑爆
    detail: { event, ok, detail, ms: Date.now() - startedAt }
  })
}

module.exports = { EVENTS, addWebhook, listWebhooks, deleteWebhook, dispatchWebhook }
