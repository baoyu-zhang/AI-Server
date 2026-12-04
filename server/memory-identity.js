'use strict'

/**
 * memory-identity.js —— AG-UI 记忆归属解析（终端用户隔离）
 *
 * ===== 职责 =====
 * 决定一次 AG-UI 请求里，长期记忆的「读写归属」是哪个人：
 * - 普通用户：永远只能用自己的身份，传什么都回落本人 —— 这是防越权的硬规则；
 * - 管理员：可以显式指定 memoryUserId（比如帮某位面试官写入岗位规则），
 *   但目标必须是 users 表里真实存在的用户，否则回落本人，防止把记忆写飞。
 *
 * ===== 为什么抽成独立模块 =====
 * 归属判定是安全逻辑，必须有纯函数单测覆盖三条路径（回落 / 指定成功 / 指定失败回落），
 * 不能只在端到端测试里间接验证。用户查询通过 findUserById 注入，
 * 测试时可以传假实现，不依赖真实数据库。
 *
 * ===== 边界 =====
 * 只解析「记忆归属」，不决定会话/附件/用量归属——那三样始终跟随调用方本人，
 * 由 routes/agui.js 保证，不能让 A 借 memoryUserId 读到 B 的会话附件。
 */

/**
 * @param {object} params
 * @param {string|undefined} params.role 调用方角色（req.user?.role）
 * @param {string|undefined} params.requested 调用方声明的 memoryUserId（forwardedProps）
 * @param {number|string} params.callerUserId 调用方真实用户 ID
 * @param {(id: string) => {id: any} | undefined} params.findUserById 按 ID 查用户
 * @returns {number|string} 最终用于记忆读写的用户 ID
 */
function resolveMemoryUserId({ role, requested, callerUserId, findUserById }) {
  // 没声明、或声明的不是字符串（防类型混淆注入）→ 用调用方本人
  if (!requested || typeof requested !== 'string') return callerUserId
  // 非管理员一律回落本人：普通用户不能指定别人的记忆池
  if (role !== 'admin') return callerUserId
  // 管理员也只能指定真实存在的用户；查不到视为非法值，回落本人
  const target = findUserById(requested)
  return target ? target.id : callerUserId
}

module.exports = { resolveMemoryUserId }
