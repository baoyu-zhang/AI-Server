/**
 * server/rbac.js —— 管理员角色引导与角色闸门
 *
 * 从 index.js 抽出（原 67~116 行）。为什么启动时做而不是注册时做：
 * 注册时判断"是不是第一个用户"很脆弱（重装库、测试造数据都会改变结果）；
 * 环境变量是显式声明，改管理员 = 改 env 重启，可预期。
 *
 * 库里 role 只存结果：env 没设时没有任何人是 admin，管理接口对所有人都 403（安全默认值）。
 */
const { randomUUID } = require('node:crypto')
const db = require('./db')
const { hashPassword } = require('./auth')

function bootstrapRbac() {
  const adminName = process.env.ADMIN_USERNAME
  const adminPassword = process.env.ADMIN_PASSWORD

  if (adminName && adminPassword) {
    // 先查再插/改，幂等——重启多少次结果都一样
    const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(adminName)
    if (!existing) {
      const id = randomUUID()
      db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(id, adminName, hashPassword(adminPassword), 'admin', Date.now())
      console.log('[rbac] 已创建管理员账号:', adminName)
    } else {
      // 密码重置为 env 值 + 确保是 admin：即使之前被降权/改密，重启即回归声明状态
      db.prepare("UPDATE users SET password_hash = ?, role = 'admin' WHERE username = ?")
        .run(hashPassword(adminPassword), adminName)
      if (existing) console.log('[rbac] 管理员已存在，密码已与 ADMIN_PASSWORD 对齐:', adminName)
    }
  } else if (adminName) {
    // 只提权不改密码（密码归用户自己管理）
    const updated = db.prepare("UPDATE users SET role = 'admin' WHERE username = ? AND role != 'admin'").run(adminName)
    if (updated.changes) console.log('[rbac] 已提升管理员:', adminName)
  } else if (adminPassword) {
    // 配了密码却没配用户名：多半是手误，明确报出来而不是静默忽略
    console.warn('[rbac] ⚠️ 检测到 ADMIN_PASSWORD 但没有 ADMIN_USERNAME，已忽略——请同时设置两个变量')
  }
}

/**
 * 管理接口的角色闸门（必须挂在 requireAuth 之后：先有身份，再谈权限）。
 * 为什么写中间件而不是每个接口里 if：判断逻辑一处收敛，漏判的风险只有"忘挂中间件"一种，
 * 而且忘挂了接口还在 requireAuth 之后，最多是自己看自己——不会变成无鉴权的公开接口。
 */
function requireAdmin(req, res, next) {
  if (req.user?.role !== 'admin') {
    return res.status(403).json({ error: '需要管理员权限' })
  }
  next()
}

module.exports = { bootstrapRbac, requireAdmin }
