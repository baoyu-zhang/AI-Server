/**
 * modules/config.js —— 客户系统 demo 的全部环境配置，集中一处。
 *
 * 演示要点：客户的 AI_SERVER_API_KEY、SSO_SECRET 都应该来自环境变量/密钥管理，
 * 不允许硬编码进仓库。没配时对应模块降级（返回可读错误），而不是带假凭证硬跑。
 */
module.exports = {
  PORT: Number(process.env.CUSTOMER_PORT) || 3100,
  // ---- MCP 模块 ----
  MCP_TOKEN: process.env.MCP_TOKEN || 'demo-token',
  // ---- AI 调用模块 ----
  AI_SERVER_URL: process.env.AI_SERVER_URL || 'http://127.0.0.1:3000',
  AI_SERVER_API_KEY: process.env.AI_SERVER_API_KEY || '',
  // ---- SSO 模块（与 AI-Server 的 SSO_ISSUERS 里对应条目一致）----
  SSO_ISS: process.env.SSO_ISS || 'oa',
  SSO_SECRET: process.env.SSO_SECRET || '',
  // ---- 演示数据 ----
  EMPLOYEES: [
    { id: 'E001', name: '张三', dept: '研发部', seat: 'A-101' },
    { id: 'E002', name: '李四', dept: '财务部', seat: 'B-203' }
  ],
  MAX_DEMO_TURNS: 10
}
