#!/usr/bin/env node
/**
 * 不启动整个 AI-Server，直接用项目的 MCP 客户端连一次 demo server。
 * 用途：确认「配置格式 + 网络 + 令牌 + 工具发现」这四件事是通的。
 */
const path = require('node:path')

// demo 强制走本目录的配置，避免外部环境变量干扰
process.env.MCP_CONFIG_FILE = path.join(__dirname, 'mcp-config.json')
delete process.env.MCP_SERVERS
delete process.env.MCP_ENABLED

const {
  initMcp,
  listMcpServers,
  callMcpTool,
  closeMcp
} = require(path.join(__dirname, '../../server/mcp-client.js'))

;(async () => {
  await initMcp()
  const servers = listMcpServers()
  console.log(JSON.stringify(servers, null, 2))

  const connected = servers.some(s => s.name === 'demo-oa' && s.connected && s.toolCount >= 2)
  let result = ''
  if (connected) {
    result = await callMcpTool('mcp__demo-oa__queryEmployee', { keyword: '张三' })
    console.log('\n[verify] queryEmployee 调用结果：\n' + result)
  }

  const ok = connected && result.includes('张三')
  await closeMcp()
  if (!ok) {
    console.error('\n[verify] 验证失败：请确认 demo server 已启动、令牌与配置一致。')
    process.exit(1)
  }
  console.log('\n[verify] MCP 接入链路已通：连接成功、发现 2 个工具、只读工具可调用。')
})().catch(err => {
  console.error('[verify] 异常：', err)
  process.exit(1)
})
