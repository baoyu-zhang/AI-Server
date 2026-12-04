#!/usr/bin/env node
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createAiClient } = require('../index.cjs')

function parseArgs(argv) {
  const args = { command: argv[0] || 'doctor' }
  for (let i = 1; i < argv.length; i += 1) {
    const item = argv[i]
    if (!item.startsWith('--')) continue
    const [key, inline] = item.slice(2).split('=')
    args[key] = inline ?? argv[++i]
  }
  return args
}

function line(label, value) {
  console.log(`  ${label.padEnd(14, ' ')} ${value}`)
}

async function doctor(args) {
  const client = createAiClient({
    baseUrl: args.url || process.env.AI_SERVER_URL || 'http://127.0.0.1:3000',
    tenantId: args.tenant || process.env.AI_TENANT_ID || '',
    auth: args.key || process.env.AI_API_KEY
      ? { mode: 'apiKey', credential: args.key || process.env.AI_API_KEY }
      : (args.session || process.env.AI_SERVER_SESSION_TOKEN
        ? { mode: 'session', credential: args.session || process.env.AI_SERVER_SESSION_TOKEN }
        : { mode: 'none' })
  })

  console.log(`AI-Server 接入自检：${client.config.baseUrl}`)
  let failed = 0

  try {
    const health = await client.health()
    line('health', `ok=${health.ok} ready=${health.ready}`)
    line('build', health.build?.version || health.build?.commit || 'unknown')
    line('scenario', JSON.stringify(health.scenario || 'unknown'))
    line('tenantMode', JSON.stringify(health.tenantMode || {}))
    line('modelEndpoint', health.modelEndpoint?.endpoint || JSON.stringify(health.modelEndpoint || {}))
    if (!health.ok || !health.ready) failed += 1
  } catch (err) {
    line('health', `FAIL ${err.message}`)
    failed += 1
  }

  if (client.auth.mode === 'none') {
    line('auth', 'SKIP 未配置 AI_API_KEY / AI_SERVER_SESSION_TOKEN')
  } else {
    try {
      const me = await client.me()
      line('auth', `${me.user?.username || 'unknown'} role=${me.user?.role || 'unknown'}`)
    } catch (err) {
      line('auth', `FAIL ${err.message}`)
      failed += 1
    }
  }

  try {
    const models = await client.models()
    const list = Array.isArray(models?.data) ? models.data : (Array.isArray(models) ? models : [])
    line('models', `${list.length} 个可用`)
  } catch (err) {
    line('models', `FAIL ${err.message}`)
    failed += 1
  }

  try {
    const mcp = await client.mcp.check(client.auth.mode === 'none' ? undefined : client.auth)
    const servers = Array.isArray(mcp?.servers) ? mcp.servers : []
    const tools = servers.reduce((sum, item) => sum + (Array.isArray(item.tools) ? item.tools.length : 0), 0)
    line('mcp', `${servers.length} 个 server / ${tools} 个工具（空列表是正常交付态）`)
  } catch (err) {
    line('mcp', `FAIL ${err.message}`)
    failed += 1
  }

  const ssoConfigured = Boolean(process.env.AI_SSO_SECRET || process.env.SSO_ISSUERS)
  line('sso', ssoConfigured ? '已配置本地签票所需环境' : 'SKIP 未配置 SSO_ISSUERS / AI_SSO_SECRET')
  line('webhook', '需 session 凭证才能注册；doctor 不会写资源')

  console.log(failed ? `\n自检失败：${failed} 项` : '\n自检通过')
  process.exitCode = failed ? 1 : 0
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.command === 'doctor') return doctor(args)
  console.log('用法：ai-client doctor [--url http://host:3000] [--key sk-...] [--session <token>] [--tenant <id>]')
  process.exitCode = 1
}

main().catch(err => {
  console.error(`ai-client 失败：${err.message}`)
  process.exitCode = 1
})
