/**
 * modules/ai-client.js —— 客户系统调我们 AI（方向：客户 → AI-Server）。
 *
 * 要点只有一条：/v1/chat/completions 是无状态的，"追问记得上文"靠客户侧
 * 把本会话的 messages 历史一起发过去（x_session_id 只是记账标识，不带历史）。
 */
const config = require('./config')

const conversations = new Map() // sessionId → messages[]（内存演示，重启即失）

async function askAi(sessionId, question) {
  if (!config.AI_SERVER_API_KEY) {
    return { status: 503, error: '未配置 AI_SERVER_API_KEY：先在 AI-Server 管理页签发 API Key，再带环境变量启动本 demo' }
  }
  const history = conversations.get(sessionId) || []
  const messages = [...history, { role: 'user', content: question }]
  try {
    const r = await fetch(`${config.AI_SERVER_URL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.AI_SERVER_API_KEY}`
      },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages,
        stream: false,
        x_session_id: sessionId
      })
    })
    const data = await r.json().catch(() => ({}))
    if (!r.ok) return { status: r.status, error: data?.error || `AI-Server 返回 ${r.status}` }
    const answer = data?.choices?.[0]?.message?.content || ''
    const next = [...messages, { role: 'assistant', content: answer }].slice(-(config.MAX_DEMO_TURNS * 2))
    conversations.set(sessionId, next)
    return { status: 200, answer, model: data?.model || '', turns: Math.floor(next.length / 2) }
  } catch (err) {
    return { status: 502, error: `调用 AI-Server 失败：${err?.message || err}` }
  }
}

function clearSession(sessionId) {
  conversations.delete(sessionId)
}

module.exports = { askAi, clearSession }
