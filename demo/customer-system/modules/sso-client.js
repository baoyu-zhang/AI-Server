/**
 * modules/sso-client.js —— SSO 免登录 + 单点登出（客户侧）。
 *
 * 覆盖三个方向：
 * A1 登录：门户后端签票 → POST AI-Server /api/auth/sso → 拿 token 建门户本地会话
 * A2 登出（门户发起）：签登出票 → POST AI-Server /api/auth/sso/logout → 我们作废该用户全部 session
 * B  登出（AI-Server 发起）：AI-Server 反通道 POST 到本模块的 /sso/logout-callback，
 *    门户验签（X-SSO-Signature）后清掉该员工的本地会话——两边登录态一起消失。
 */
const crypto = require('node:crypto')
const { requireFromServer } = require('./deps')
const express = requireFromServer('express') // demo 复用 server/node_modules
const config = require('./config')
const portal = require('./portal-session')
const webhookReceiver = require('./webhook-receiver')

/**
 * 签票：与 AI-Server sso.js 的 verifyTicket 完全对称。
 * payload：iss/sub/iat/exp/jti；exp 必须 ≤ iat + SSO_TICKET_TTL_S（默认 300s）。
 */
function signTicket(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  const mac = crypto.createHmac('sha256', config.SSO_SECRET).update(body).digest('base64url')
  return `${body}.${mac}`
}

function buildLoginTicket(employee) {
  const now = Math.floor(Date.now() / 1000)
  return signTicket({
    iss: config.SSO_ISS,
    sub: employee.id,            // 外部唯一标识：demo 用工号，真实系统用员工 uid
    name: employee.name,
    iat: now,
    exp: now + 120,
    jti: crypto.randomUUID()
  })
}

/** 方向 A2：签登出票（payload 结构与登录票相同，AI-Server 靠 jti 一次性消费防重放） */
function buildLogoutTicket(employee) {
  return buildLoginTicket(employee)
}

async function ssoPost(path, body, extraHeaders = {}) {
  const r = await fetch(`${config.AI_SERVER_URL}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...extraHeaders },
    body: JSON.stringify(body)
  })
  const data = await r.json().catch(() => ({}))
  return { status: r.status, data }
}

function registerRouter(app) {
  const router = express.Router()

  // ===== A1：浏览器点击「免登录进入 AI」 → 302 到门户主页（本地会话已建立） =====
  router.get('/portal/login', async (req, res) => {
    const employee = portal.findEmployee(req.query.employee)
    if (!employee) return res.status(400).json({ error: `未知员工：${req.query.employee}（可用 E001/E002）` })
    if (!config.SSO_SECRET) {
      return res.status(503).json({ error: '未配置 SSO_SECRET：需要与 AI-Server 的 SSO_ISSUERS 里同 iss 的 secret 一致' })
    }
    try {
      const { status, data } = await ssoPost('/api/auth/sso', { ticket: buildLoginTicket(employee) })
      if (status !== 200 || !data.token) {
        return res.status(502).json({ error: `AI-Server SSO 返回 ${status}`, detail: data })
      }
      const sid = portal.createSession(employee, data.token)
      // SSO 换来的 token 是 session 凭证——正好用于注册 webhook（管理操作不允许 API Key）。
      // 失败不阻断登录：本机地址默认被 AI-Server 的 SSRF 防护拦，控制台会给出提示。
      webhookReceiver.registerWithAiServer(data.token, `http://127.0.0.1:${config.PORT}/webhooks/ai-server`)
        .then(r => {
          if (r.ok) console.log(`[sso-client] webhook 注册成功（id=${r.id}）`)
          else console.warn(`[sso-client] webhook 注册失败（${r.status}）：${r.error}\n  提示：demo 是本机地址，AI-Server 需开 WEBHOOK_ALLOW_PRIVATE=1 才能注册`)
        })
        .catch(() => {})
      res.redirect(302, `/portal?sid=${sid}`)
    } catch (err) {
      res.status(502).json({ error: `连不上 AI-Server：${err?.message || err}` })
    }
  })

  // ===== A2：门户登出 → 方向 A 登出票 → AI-Server 作废该用户全部 session =====
  router.post('/portal/logout', async (req, res) => {
    const session = portal.getSession(req.body?.sid)
    if (!session) return res.status(404).json({ error: '门户会话不存在或已过期' })
    if (!config.SSO_SECRET) return res.status(503).json({ error: '未配置 SSO_SECRET' })
    try {
      const { status, data } = await ssoPost('/api/auth/sso/logout', {
        ticket: buildLogoutTicket(session.employee)
      })
      portal.dropSession(req.body.sid)
      res.json({ ok: true, aiServerStatus: status, aiRevoked: data?.revoked })
    } catch (err) {
      res.status(502).json({ error: `连不上 AI-Server：${err?.message || err}` })
    }
  })

  // ===== 方向 B：AI-Server 反通道登出通知（收方必须验签 + 幂等） =====
  // 原始字节来自 server.cjs 的 express.json verify 钩子（req.rawBody）
  router.post('/sso/logout-callback', (req, res) => {
    const raw = req.rawBody
    if (!raw) return res.status(400).json({ error: '缺少通知体' })
    const sig = String(req.headers['x-sso-signature'] || '')
    const expected = 'sha256=' + crypto.createHmac('sha256', config.SSO_SECRET).update(raw).digest('hex')
    if (!config.SSO_SECRET || sig !== expected) {
      return res.status(401).json({ error: 'X-SSO-Signature 校验失败' })
    }
    let payload
    try { payload = JSON.parse(raw.toString('utf8')) } catch { return res.status(400).json({ error: '通知体不可解析' }) }
    if (payload?.event !== 'logout' || !payload?.sub) {
      return res.status(400).json({ error: '通知体缺少 event/sub' })
    }
    const cleared = portal.dropAllByExternalId(payload.sub)
    console.log(`[sso-callback] 收到 AI-Server 登出通知：sub=${payload.sub} 清掉本地会话 ${cleared} 个`)
    res.json({ ok: true, cleared }) // 幂等：重复通知返回同样的 cleared=0
  })

  // 门户主页：演示当前登录态 + 各能力入口
  router.get('/portal', (req, res) => {
    const session = portal.getSession(req.query.sid)
    if (!session) {
      return res.status(200).type('html').send('<!doctype html><meta charset="utf-8"><p>会话不存在或已登出。<a href="/">回首页</a></p>')
    }
    res.type('html').send(`<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>客户门户（demo）</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;line-height:1.7}code{background:#f2f2f2;padding:2px 6px;border-radius:4px}button{margin:4px 0}pre{white-space:pre-wrap;background:#fafafa;padding:12px;border-radius:8px}</style></head>
<body>
<h1>客户门户（demo）</h1>
<p>当前登录：<b>${session.employee.name}</b>（${session.employee.id}，${session.employee.dept}），
AI-Server 会话：<code>${session.aiToken.slice(0, 12)}…</code></p>
<p><button onclick="location.href='/'">回首页</button>
<button onclick="logout()">门户登出（方向 A：顺带作废 AI-Server 该用户全部会话）</button></p>
<pre id="out"></pre>
<script>
var sid = '${req.query.sid}'
async function post(url, body) {
  var r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || { sid }) })
  return r.json()
}
async function logout() {
  var d = await post('/portal/logout')
  document.getElementById('out').textContent = '门户已登出；AI-Server 作废 session 数：' + (d.aiRevoked ?? d.error)
}
</script>
</body></html>`)
  })

  app.use(router)
}

module.exports = { registerRouter, signTicket, buildLoginTicket }
