'use strict'

/**
 * 零依赖 .env 读取：只读取本 demo 目录下的 .env，不覆盖已有环境变量。
 * 这样既能 `node server.cjs` 直接跑，也能用 `PORT=3300 node server.cjs` 临时覆盖。
 */
const fs = require('node:fs')
const path = require('node:path')

const ROOT = path.resolve(__dirname, '..')

function loadEnv(file = path.join(ROOT, '.env')) {
  if (!fs.existsSync(file)) return
  const text = fs.readFileSync(file, 'utf8')
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/)
    if (!m) continue
    const key = m[1]
    if (process.env[key] !== undefined) continue
    let value = m[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    } else {
      // 行尾注释只在未被引号包裹时剥离
      const idx = value.indexOf(' #')
      if (idx >= 0) value = value.slice(0, idx).trim()
    }
    process.env[key] = value
  }
}

loadEnv()

const config = {
  root: ROOT,
  port: Number(process.env.PILOT_PORT) || 3200,
  baseUrl: (process.env.AI_SERVER_URL || 'http://127.0.0.1:3000').replace(/\/+$/, ''),
  tenantId: process.env.AI_TENANT_ID || '',
  apiKey: process.env.AI_SERVER_API_KEY || '',
  sessionToken: process.env.AI_SERVER_SESSION_TOKEN || '',
  webhookUrl: process.env.WEBHOOK_PUBLIC_URL || `http://127.0.0.1:${Number(process.env.PILOT_PORT) || 3200}/webhooks/ai-server`,
  webhookSecret: process.env.WEBHOOK_SECRET || '',
  ssoIssuer: process.env.AI_SSO_ISSUER || '',
  ssoSecret: process.env.AI_SSO_SECRET || '',
  dataFile: path.join(ROOT, 'data', 'pilot-store.json'),
  publicDir: path.join(ROOT, 'public')
}

module.exports = { config, ROOT, loadEnv }
