'use strict'

const { createAiClient } = require('../index.cjs')

const client = createAiClient({
  baseUrl: process.env.AI_SERVER_URL || 'http://127.0.0.1:3000',
  tenantId: process.env.AI_TENANT_ID || '',
  auth: { mode: 'apiKey', credential: process.env.AI_API_KEY || '<API_KEY>' },
  chat: { transport: 'openai' },
  webhook: { secret: process.env.AI_WEBHOOK_SECRET },
  sso: { issuer: 'oa', secret: process.env.AI_SSO_SECRET },
  mcp: {
    name: 'our-oa',
    transport: 'http',
    url: 'https://oa.example.com/mcp',
    headers: { Authorization: 'Bearer <客户系统服务令牌>' },
    allowTools: ['queryEmployee', 'listOpenTickets'],
    requireApproval: ['createTicket']
  }
})

async function main() {
  console.log('1. 健康检查', await client.health())

  for await (const event of client.chat({
    messages: [{ role: 'user', content: '用一句话说明什么是 RAG' }],
    stream: true
  })) {
    if (event.type === 'text') process.stdout.write(event.delta)
    if (event.type === 'usage') console.log('\n用量', event)
  }

  const ticket = client.sso.ticket({ sub: 'emp-1001', name: '张三' })
  console.log('2. SSO 票据', ticket.slice(0, 40) + '...')

  console.log('3. MCP 配置片段（写到 deploy/.env）', client.mcp.envLine())

  console.log('4. 注册 Webhook 需要 session 凭证：')
  console.log('   client.webhook.register({ url, events, sessionToken })')

  console.log('5. 接收 Webhook：app.post("/hooks/ai-server", express.raw({type:"application/json"}), client.webhook.expressHandler(...))')
}

main().catch(err => {
  console.error(err.message)
  process.exitCode = 1
})
