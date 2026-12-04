'use strict'

/**
 * test-memory-identity.cjs —— resolveMemoryUserId 三条路径的纯函数单测
 *
 * 不依赖数据库与网络：findUserById 用假实现注入。
 * 运行：node server/test-memory-identity.cjs
 */

const { resolveMemoryUserId } = require('./memory-identity')

const USERS = {
  'u-admin': { id: 'u-admin' },
  'u-alice': { id: 'u-alice' },
  'u-bob': { id: 'u-bob' }
}
const findUserById = id => USERS[id]

let pass = 0
let fail = 0
function check(name, actual, expected) {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (ok) { pass++; console.log(`  PASS ${name} -> ${JSON.stringify(actual)}`) }
  else { fail++; console.error(`  FAIL ${name}: got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`) }
}

console.log('== 路径①：普通用户无论如何指定，都回落本人 ==')
check('普通用户指定他人', resolveMemoryUserId({
  role: 'user', requested: 'u-bob', callerUserId: 'u-alice', findUserById
}), 'u-alice')
check('普通用户指定管理员', resolveMemoryUserId({
  role: 'user', requested: 'u-admin', callerUserId: 'u-alice', findUserById
}), 'u-alice')
check('普通用户指定不存在的用户', resolveMemoryUserId({
  role: 'user', requested: 'u-ghost', callerUserId: 'u-alice', findUserById
}), 'u-alice')
check('角色缺失（未认证上下文兜底）', resolveMemoryUserId({
  role: undefined, requested: 'u-bob', callerUserId: 'u-alice', findUserById
}), 'u-alice')

console.log('== 路径②：管理员可以指定真实存在的用户 ==')
check('管理员指定 alice', resolveMemoryUserId({
  role: 'admin', requested: 'u-alice', callerUserId: 'u-admin', findUserById
}), 'u-alice')
check('管理员指定 bob', resolveMemoryUserId({
  role: 'admin', requested: 'u-bob', callerUserId: 'u-admin', findUserById
}), 'u-bob')

console.log('== 路径③：管理员指定非法值，回落本人 ==')
check('管理员指定不存在的用户', resolveMemoryUserId({
  role: 'admin', requested: 'u-ghost', callerUserId: 'u-admin', findUserById
}), 'u-admin')
check('管理员指定非字符串（数字注入）', resolveMemoryUserId({
  role: 'admin', requested: 123, callerUserId: 'u-admin', findUserById
}), 'u-admin')
check('管理员指定空串', resolveMemoryUserId({
  role: 'admin', requested: '', callerUserId: 'u-admin', findUserById
}), 'u-admin')
check('未声明 memoryUserId', resolveMemoryUserId({
  role: 'admin', requested: undefined, callerUserId: 'u-admin', findUserById
}), 'u-admin')

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
