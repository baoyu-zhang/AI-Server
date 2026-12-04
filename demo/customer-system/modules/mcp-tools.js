/**
 * modules/mcp-tools.js —— 客户系统把自己暴露成 MCP 工具（方向：AI → 客户系统）。
 *
 * 与 webhook/SSO 相反的方向：不是客户调 AI，而是 AI-Server 的模型在对话中
 * 调用客户系统的能力。客户侧用官方 SDK 起 Streamable HTTP MCP Server，
 * AI-Server 侧用 MCP_SERVERS / MCP_CONFIG_FILE 配置连进来。
 */
const config = require('./config')

const EMPLOYEES = config.EMPLOYEES

function queryEmployees(keyword) {
  const k = String(keyword || '').trim()
  const rows = EMPLOYEES.filter(e => e.name.includes(k) || e.id.includes(k))
  return rows.length ? JSON.stringify(rows, null, 2) : `未找到匹配 ${k} 的员工`
}

/**
 * 注册 /mcp 端点（Streamable HTTP，无状态）：
 * 每个 POST 新建 server+transport，响应 close 即销毁——演示进程无需维护会话表。
 */
function registerMcp(requireFromServer, app) {
  const { McpServer } = requireFromServer('@modelcontextprotocol/sdk/server/mcp.js')
  const { StreamableHTTPServerTransport } = requireFromServer('@modelcontextprotocol/sdk/server/streamableHttp.js')
  const { z } = requireFromServer('zod')

  function buildServer() {
    const server = new McpServer({ name: 'demo-oa', version: '1.0.0' })

    // 只读工具：AI-Server 的 auto 审批策略下直接执行，不弹审批
    server.registerTool('queryEmployee', {
      title: '查员工',
      description: '按姓名或工号查员工信息（只读演示）',
      inputSchema: { keyword: z.string().describe('姓名或工号') },
      annotations: { readOnlyHint: true }
    }, async ({ keyword }) => ({ content: [{ type: 'text', text: queryEmployees(keyword) }] }))

    // 写工具：auto 策略下弹人工审批；/v1 通道不挂审批工具，必须走 /agui
    server.registerTool('createTicket', {
      title: '创建工单',
      description: '在 OA 里新建一条工单（写操作演示，会走审批）',
      inputSchema: {
        title: z.string().describe('工单标题'),
        detail: z.string().describe('工单详情')
      },
      annotations: { destructiveHint: true }
    }, async ({ title, detail }) => {
      const id = `T-${Date.now()}`
      return { content: [{ type: 'text', text: `已创建工单 ${id}：${title} / ${detail}` }] }
    })

    return server
  }

  // Bearer 校验：AI-Server 的 mcp-client 会把配置里的 headers.Authorization 原样带过来
  app.use('/mcp', (req, res, next) => {
    if (req.get('authorization') !== `Bearer ${config.MCP_TOKEN}`) {
      return res.status(401).json({ jsonrpc: '2.0', error: { code: -32000, message: 'unauthorized' }, id: null })
    }
    next()
  })

  app.post('/mcp', async (req, res) => {
    const server = buildServer()
    try {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
      await server.connect(transport)
      await transport.handleRequest(req, res, req.body)
      res.on('close', () => { transport.close(); server.close() })
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ jsonrpc: '2.0', error: { code: -32603, message: err?.message || String(err) }, id: null })
      }
    }
  })
  app.get('/mcp', (_req, res) => res.status(405).end())
  app.delete('/mcp', (_req, res) => res.status(405).end())
}

module.exports = { registerMcp, queryEmployees }
