/**
 * server/session-ownership.js —— 会话归属表
 *
 * 从 index.js 抽出。sessionId 由前端生成，属于不可信输入：不绑定归属的话，
 * B 用户拿 A 的 sessionId 就能把附件传进 A 的会话、读到 A 的附件清单。
 * claim 一次后绑定不变。
 *
 * 独立成模块的原因：/agui、/api/documents/context、/api/session-files/* 四处
 * 都要问同一个归属。各写各的就必然出现「有一处忘了问」的越权口子，
 * 收敛到一个函数后才谈得上"结构上不可能漏"。
 */
const sessionOwners = new Map() // sessionId -> userId

/** 声明会话归属。返回 false 表示该会话属于别人，调用方必须拒绝请求 */
function claimSession(sessionId, userId) {
  const owner = sessionOwners.get(sessionId)
  if (owner === undefined) {
    sessionOwners.set(sessionId, userId)
    return true
  }
  return owner === userId
}

module.exports = { claimSession }
