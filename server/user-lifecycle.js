'use strict'

/**
 * user-lifecycle.js —— 管理员代建账号 / 重置密码 / 彻底删号
 *
 * ===== 为什么单独一个模块 =====
 * 删号看起来是「DELETE FROM users 一行」，实际要扫五个地方：
 *   ① 有外键的表（sessions / threads / user_memory / chat_images / api_keys /
 *      webhooks / sso_identities）→ ON DELETE CASCADE 自动清；
 *   ② 没有外键但带 user_id 的表（model_usage / audit_log / thread_runs）→ 手工清；
 *   ③ 磁盘文件（会话附件 JSON、聊天图片）→ 先查路径再删文件；
 *   ④ 独立向量索引（memory-vector / rag-vector 的 JSON）→ SQLite 外键管不到；
 *   ⑤ 缓存态（会话归属表等内存状态）→ 进程内丢弃。
 * 任何一处漏掉，结果就是「号删了但数据还在」——合规删除权只走了半个流程。
 * 把这些收在一个函数里，管理接口和将来的定时清理共用同一条路径。
 *
 * ===== 审计记录怎么处理 =====
 * audit_log.user_id 刻意不加外键：审计是「谁在什么时候做了什么」的留痕，
 * 不能因为账号被删就把历史操作洗掉。删号时保留审计行，但把 user_id 置 NULL、
 * actor 保留用户名（那是一段历史事实，不是可登录账号）。
 * 这样「删号」不等于「抹掉审计」——PIPL 的删除权针对个人数据，不针对合规留痕。
 */
const crypto = require('node:crypto')
const db = require('./db')
const { hashPassword, verifyPassword } = require('./auth')
const { log } = require('./logger')
const sessionFilesStore = require('./session-files-store')
const imageStore = require('./image-store')
const { deleteMemoryVectors } = require('./memory-vector')
const { deleteDocumentByFileId } = require('./rag-vector')

const USERNAME_RE = /^[a-zA-Z0-9_-]{3,32}$/
const MIN_PASSWORD = 8 // 与 /account/password 的「新密码至少 8 位」同一口径

/**
 * 管理员代建账号。与自助注册的区别：不过 IP 限流、不看邀请码（管理员是受信任的
 * 内部动作），但用户名格式/密码长度/重名校验一律照旧，避免留下弱口令账号。
 * 默认 role=user；允许显式建 admin（例如第一个管理员之外再补一个），但调用方
 * 必须已经是 admin session，且审计会记下 target role。
 * @returns {{ok:true,id:string,role:string}|{error:string,status:number}}
 */
function createUser({ username, password, role = 'user' }) {
  const name = String(username || '').trim()
  const pass = String(password || '')
  if (!USERNAME_RE.test(name)) return { error: '用户名只能包含字母、数字、_ 或 -，长度 3~32', status: 400 }
  if (pass.length < MIN_PASSWORD) return { error: `密码至少 ${MIN_PASSWORD} 位`, status: 400 }
  if (role !== 'user' && role !== 'admin') return { error: 'role 只能是 user 或 admin', status: 400 }
  if (db.prepare('SELECT id FROM users WHERE username = ?').get(name)) {
    return { error: '用户名已被占用', status: 409 }
  }
  const id = crypto.randomUUID()
  db.prepare('INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, name, hashPassword(pass), role, Date.now())
  return { ok: true, id, role }
}

/**
 * 管理员重置他人密码。
 * 关键动作：撤销该用户【全部】session——和「自己改密码保留当前 token」相反，
 * 管理员重置通常发生在「员工离职 / 账号疑似泄露」场景，旧会话必须全部失效。
 * 不校验旧密码（管理员不需要知道旧密码），但审计记清楚谁改的。
 */
function resetPassword(userId, password) {
  const pass = String(password || '')
  if (pass.length < MIN_PASSWORD) return { error: `新密码至少 ${MIN_PASSWORD} 位`, status: 400 }
  const target = db.prepare('SELECT id, username FROM users WHERE id = ?').get(userId)
  if (!target) return { error: '用户不存在', status: 404 }
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(pass), userId)
  const revoked = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId).changes
  return { ok: true, revokedSessions: revoked, username: target.username }
}

/**
 * 彻底删除用户及其全部数据。返回清理清单，给审计和调用方核对。
 * 向量索引清理是异步的（Vectra 文件 IO），这里 fire-and-forget 并挂 .catch——
 * 不能让「索引文件暂时不可写」导致账号删不掉；索引是可重建缓存，SQLite 才是事实源。
 */
function deleteUser(userId) {
  const target = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(userId)
  if (!target) return { error: '用户不存在', status: 404 }

  // ---- ③ 磁盘文件：先查路径，再删文件，最后删表行（表行由 FK CASCADE 也会删，但先删文件不会漏）----
  const docRows = db.prepare('SELECT file_id FROM session_files WHERE user_id = ?').all(userId)
  const imageRows = db.prepare('SELECT file_id FROM chat_images WHERE user_id = ?').all(userId)
  const removed = { docFiles: 0, images: 0, vectorDocs: 0, memoryVectors: 0 }

  // ① 向量索引：删掉该用户的记忆向量与上传文档向量（否则检索还会召回"查无实据"的条目）
  const memoryIds = db.prepare('SELECT id FROM user_memory WHERE user_id = ?').all(userId).map(r => r.id)
  if (memoryIds.length) {
    void deleteMemoryVectors(userId, memoryIds).then(n => { removed.memoryVectors = n }).catch(err => {
      log.warn('[user-lifecycle] 记忆向量清理失败（可重建）', { userId, error: err?.message })
    })
  }
  for (const row of docRows) {
    void deleteDocumentByFileId(row.file_id, userId).then(ok => { if (ok) removed.vectorDocs++ }).catch(err => {
      log.warn('[user-lifecycle] 文档向量清理失败（可重建）', { fileId: row.file_id, error: err?.message })
    })
  }

  removed.docFiles = sessionFilesStore.deleteByUser(userId)
  for (const row of imageRows) if (imageStore.deleteImage(row.file_id)) removed.images++

  // ---- ② 无外键表手工清 ----
  // thread_runs.user_id 没有外键，但它引用 threads（有 CASCADE）——删 threads 会连带删，
  // 这里再按 user_id 删一遍是防御：将来若有人去掉 thread→run 的外键，也不会漏。
  const counts = {}
  for (const [name, sql] of [
    ['threadRuns', 'DELETE FROM thread_runs WHERE user_id = ?'],
    ['usage', 'DELETE FROM model_usage WHERE user_id = ?'],
    ['memory', 'DELETE FROM user_memory WHERE user_id = ?'],
    ['threads', 'DELETE FROM threads WHERE user_id = ?'],
    ['sessions', 'DELETE FROM sessions WHERE user_id = ?'],
    ['apiKeys', 'DELETE FROM api_keys WHERE user_id = ?'],
    ['webhooks', 'DELETE FROM webhooks WHERE user_id = ?'],
    ['ssoIdentities', 'DELETE FROM sso_identities WHERE user_id = ?']
  ]) {
    counts[name] = db.prepare(sql).run(userId).changes
  }
  // 审计留痕：不删，只把 user_id 置空（actor 用户名保留为历史事实）
  counts.auditAnonymized = db.prepare('UPDATE audit_log SET user_id = NULL WHERE user_id = ?').run(userId).changes

  // ---- ⑤ users 表最后删：FK CASCADE 兜底所有引用 ----
  db.prepare('DELETE FROM users WHERE id = ?').run(userId)

  return { ok: true, username: target.username, removed, counts }
}

/** 校验：删除目标不能是最后一个管理员，也不能是自己（防自锁） */
function canDelete(target, callerUserId) {
  if (target.id === callerUserId) return { error: '不能删除自己', status: 400 }
  if (target.role === 'admin') {
    const n = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n
    if (n <= 1) return { error: '不能删除最后一个管理员', status: 400 }
  }
  return { ok: true }
}

module.exports = { createUser, resetPassword, deleteUser, canDelete, USERNAME_RE, MIN_PASSWORD, verifyPassword }
