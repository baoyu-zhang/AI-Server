/**
 * modules/portal-session.js —— 客户门户自己的登录态（模拟）。
 *
 * 演示口径：客户门户有它自己的员工会话体系；AI-Server 的 session 对门户后端
 * 只是"代表某个员工调 AI 的凭证"。两个体系通过 SSO 身份映射（sub=员工工号）对上。
 * 真实项目里这块就是客户已有的登录系统，这里用内存 Map 代替。
 */
const crypto = require('node:crypto')
const config = require('./config')

// portalSid → { employee, aiToken, createdAt }
const sessions = new Map()
// 员工工号 → portalSid 集合（单点登出方向 B 收到通知时，按 sub 清掉该员工全部本地会话）
const byEmployee = new Map()

function createSession(employee, aiToken) {
  const sid = crypto.randomBytes(16).toString('hex')
  sessions.set(sid, { employee, aiToken, createdAt: Date.now() })
  if (!byEmployee.has(employee.id)) byEmployee.set(employee.id, new Set())
  byEmployee.get(employee.id).add(sid)
  return sid
}

function getSession(sid) {
  return sessions.get(String(sid || '')) || null
}

/** 员工在门户登出：清它自己的 sid（AI-Server 侧由方向 A 登出票据负责） */
function dropSession(sid) {
  const s = sessions.get(sid)
  if (!s) return false
  sessions.delete(sid)
  byEmployee.get(s.employee.id)?.delete(sid)
  return true
}

/** 单点登出方向 B：AI-Server 通知"这个外部用户已登出"，清掉该员工全部本地会话 */
function dropAllByExternalId(externalId) {
  const ids = byEmployee.get(String(externalId))
  if (!ids) return 0
  let n = 0
  for (const sid of ids) { sessions.delete(sid); n++ }
  byEmployee.delete(String(externalId))
  return n
}

function listEmployees() {
  return config.EMPLOYEES
}

function findEmployee(id) {
  return config.EMPLOYEES.find(e => e.id === String(id || '')) || null
}

module.exports = { createSession, getSession, dropSession, dropAllByExternalId, listEmployees, findEmployee }
