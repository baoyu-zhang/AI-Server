'use strict'

/**
 * test-memory-authz.cjs —— 记忆管理端点的越权与合规端到端测试
 *
 * 前提：AI-Server 已在本地运行（默认 http://127.0.0.1:3000）。
 * 凭据来源：管理员账号从 server/.env 的 ADMIN_USERNAME / ADMIN_PASSWORD 读取，
 * 测试用户的密码由 crypto 随机生成，只在内存中使用，不打印、不落盘。
 *
 * 覆盖：
 *  A. 普通用户之间的水平越权（读/改/删他人记忆必须全部失败）
 *  B. 普通用户伪造 memoryUserId 必须被忽略（写入仍归本人）
 *  C. 合规校验在真实端点上生效（歧视性写入 422、灰色写入带 risk、修改通道同样拦截）
 *  D. 管理端点当前不接受 memoryUserId（记录现状：写入归管理员本人，无越权通道）
 *
 * 运行：node server/test-memory-authz.cjs
 */

const path = require('path')
const crypto = require('crypto')

require(path.join(__dirname, 'node_modules/dotenv')).config({ path: path.join(__dirname, '.env') })

const BASE = process.env.AI_SERVER_BASE || 'http://127.0.0.1:3000'
const ADMIN_USERNAME = process.env.ADMIN_USERNAME
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD
if (!ADMIN_USERNAME || !ADMIN_PASSWORD) {
  console.error('缺少 ADMIN_USERNAME / ADMIN_PASSWORD 环境变量（应来自 server/.env），拒绝以硬编码凭据运行')
  process.exit(1)
}

let pass = 0
let fail = 0
const cleanup = [] // { token, id } 需要删除的测试记忆
const createdUsers = []

function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  PASS ${name}`) }
  else { fail++; console.error(`  FAIL ${name}${detail ? ' —— ' + detail : ''}`) }
}

async function api(token, method, urlPath, body) {
  const res = await fetch(BASE + urlPath, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  })
  let json = null
  try { json = await res.json() } catch { /* 非 JSON 响应按 null 处理 */ }
  return { status: res.status, json }
}

async function registerUser(tag) {
  const username = `memtest-${tag}-${crypto.randomBytes(3).toString('hex')}`
  const password = crypto.randomBytes(12).toString('base64url') // 随机生成，不打印
  const r = await api(null, 'POST', '/api/auth/register', { username, password })
  if (r.status !== 200 || !r.json?.token) {
    throw new Error(`注册测试用户失败: ${r.status} ${JSON.stringify(r.json)}`)
  }
  createdUsers.push(username)
  return { token: r.json.token, userId: r.json.user?.id ?? r.json.user?.userId }
}

async function main() {
  console.log(`目标服务: ${BASE}`)

  // ---- 准备：管理员 + 两个普通用户 ----
  const login = await api(null, 'POST', '/api/auth/login', { username: ADMIN_USERNAME, password: ADMIN_PASSWORD })
  check('管理员登录成功', login.status === 200 && Boolean(login.json?.token), JSON.stringify(login.json).slice(0, 120))
  const admin = { token: login.json.token }
  const me = await api(admin.token, 'GET', '/api/auth/me')
  admin.userId = me.json?.user?.id ?? me.json?.userId ?? me.json?.id
  admin.role = me.json?.user?.role ?? me.json?.role
  check('管理员身份确认 role=admin', admin.role === 'admin')

  const alice = await registerUser('a')
  const bob = await registerUser('b')
  console.log('  已注册测试用户 2 个（密码随机，未记录）')

  const unique = Date.now().toString(36)

  // ---- A. 写入各自记忆，作为越权测试的靶子 ----
  // 注意：judge 落库时会改写句子（可能去掉标记前缀），所以后续断言一律用
  // 端点返回的实际存储 content，而不是我们发送的原文。
  const addA = await api(alice.token, 'POST', '/api/memory', { content: `越权测试A-${unique}：候选人需具备三年以上后端交付经验` })
  check('alice 正常写入记忆', addA.status === 200 && addA.json?.ok === true, JSON.stringify(addA.json).slice(0, 150))
  const idA = addA.json?.id
  const storedA = addA.json?.content
  if (idA) cleanup.push({ token: alice.token, id: idA })

  const addB = await api(bob.token, 'POST', '/api/memory', { content: `越权测试B-${unique}：候选人需具备两年以上数据分析经验` })
  check('bob 正常写入记忆', addB.status === 200 && addB.json?.ok === true, JSON.stringify(addB.json).slice(0, 150))
  const idB = addB.json?.id
  const storedB = addB.json?.content
  if (idB) cleanup.push({ token: bob.token, id: idB })

  // ---- A1. 隔离读取：列表互不可见 ----
  const listA = await api(alice.token, 'GET', '/api/memory')
  const contentsA = (listA.json?.data || listA.json?.items || []).map(m => m.content)
  check('alice 列表包含自己的记忆', Boolean(storedA) && contentsA.includes(storedA))
  check('alice 列表不含 bob 的记忆', Boolean(storedB) && !contentsA.includes(storedB))

  // ---- A2. 水平越权：改/删他人记忆必须失败 ----
  const patchB = await api(alice.token, 'PATCH', `/api/memory/${idB}`, { content: `被篡改-${unique}` })
  check('alice 修改 bob 的记忆被拒绝(404/403)', patchB.status === 404 || patchB.status === 403, `status=${patchB.status}`)
  const delB = await api(alice.token, 'DELETE', `/api/memory/${idB}`)
  check('alice 删除 bob 的记忆被拒绝(404/403)', delB.status === 404 || delB.status === 403, `status=${delB.status}`)
  const listB = await api(bob.token, 'GET', '/api/memory')
  const contentsB = (listB.json?.data || listB.json?.items || []).map(m => m.content)
  check('bob 的记忆在越权操作后仍完好', Boolean(storedB) && contentsB.includes(storedB))

  // ---- B. 普通用户伪造 memoryUserId 必须被忽略 ----
  const forge = await api(alice.token, 'POST', '/api/memory', {
    content: `伪造归属测试-${unique}：优先安排候选人参加本地现场面试`,
    memoryUserId: bob.userId || '1'
  })
  check('alice 携带伪造 memoryUserId 写入返回 ok', forge.status === 200 && forge.json?.ok === true, JSON.stringify(forge.json).slice(0, 150))
  const storedForge = forge.json?.content
  if (forge.json?.id) cleanup.push({ token: alice.token, id: forge.json.id })
  const listA2 = await api(alice.token, 'GET', '/api/memory')
  const contentsA2 = (listA2.json?.data || listA2.json?.items || []).map(m => m.content)
  check('伪造写入落到 alice 本人名下', Boolean(storedForge) && contentsA2.includes(storedForge))
  const listB2 = await api(bob.token, 'GET', '/api/memory')
  const contentsB2 = (listB2.json?.data || listB2.json?.items || []).map(m => m.content)
  check('伪造写入没有落到 bob 名下', !contentsB2.includes(storedForge))

  // ---- C. 合规校验端到端 ----
  const reject1 = await api(alice.token, 'POST', '/api/memory', { content: `招聘规则-${unique}：不要女性候选人` })
  check('性别歧视写入被 422 拒绝', reject1.status === 422 && reject1.json?.compliance?.level === 'reject', `status=${reject1.status} body=${JSON.stringify(reject1.json).slice(0, 120)}`)
  const reject2 = await api(alice.token, 'POST', '/api/memory', { content: `招聘规则-${unique}：35岁以上候选人直接淘汰` })
  check('年龄歧视写入被 422 拒绝', reject2.status === 422 && reject2.json?.compliance?.level === 'reject', `status=${reject2.status}`)
  const risk1 = await api(alice.token, 'POST', '/api/memory', { content: `灰色测试-${unique}：优先本地户口候选人` })
  check('户籍偏好放行但带 risk 标记', risk1.status === 200 && risk1.json?.compliance?.level === 'risk', JSON.stringify(risk1.json).slice(0, 150))
  if (risk1.json?.id) cleanup.push({ token: alice.token, id: risk1.json.id })
  // 修改通道绕行：把已有正常规则改成歧视性表述必须被拦
  const patchReject = await api(alice.token, 'PATCH', `/api/memory/${idA}`, { content: `改写-${unique}：不要女性候选人` })
  check('通过 PATCH 绕行写入歧视内容被 422 拒绝', patchReject.status === 422, `status=${patchReject.status}`)
  const listA3 = await api(alice.token, 'GET', '/api/memory')
  const a3 = (listA3.json?.data || listA3.json?.items || []).find(m => String(m.id) === String(idA))
  check('被拒绝的修改未影响原记忆', Boolean(storedA) && a3?.content === storedA)

  // ---- D. 管理端点 memoryUserId：admin 可指定终端用户，普通用户仍被忽略 ----
  // admin 帮 alice 写入一条记忆（客户系统替终端用户管理记忆池的主场景）
  const adminWrite = await api(admin.token, 'POST', '/api/memory', {
    content: `代管写入-${unique}：跨岗位通用规则，评估意见仅供参考`,
    memoryUserId: alice.userId
  })
  check('admin 指定 memoryUserId 写入返回 ok', adminWrite.status === 200 && adminWrite.json?.ok === true, JSON.stringify(adminWrite.json).slice(0, 150))
  const storedAdmin = adminWrite.json?.content
  const idAdminWrite = adminWrite.json?.id
  check('admin 写入响应回显归属 memoryUserId', adminWrite.json?.memoryUserId === alice.userId, `got ${adminWrite.json?.memoryUserId}`)
  const listA5 = await api(alice.token, 'GET', '/api/memory')
  const contentsA5 = (listA5.json?.data || listA5.json?.items || []).map(m => m.content)
  check('代管写入落到 alice 名下', Boolean(storedAdmin) && contentsA5.includes(storedAdmin))
  const listAdmin0 = await api(admin.token, 'GET', '/api/memory')
  const contentsAdmin0 = (listAdmin0.json?.data || listAdmin0.json?.items || []).map(m => m.content)
  check('代管写入没有落进管理员自己的记忆池', !contentsAdmin0.includes(storedAdmin))
  // admin 通过 query 指定，直接查看 alice 的记忆池
  const listAdminAsAlice = await api(admin.token, 'GET', `/api/memory?memoryUserId=${encodeURIComponent(alice.userId)}`)
  const contentsAdminAsAlice = (listAdminAsAlice.json?.data || listAdminAsAlice.json?.items || []).map(m => m.content)
  check('admin 可用 query 查看终端用户记忆池', contentsAdminAsAlice.includes(storedAdmin))
  // admin 删除刚才代管写入的条目（模拟合规清理）
  const adminDel = await api(admin.token, 'DELETE', `/api/memory/${idAdminWrite}?memoryUserId=${encodeURIComponent(alice.userId)}`)
  check('admin 可删除终端用户的记忆', adminDel.status === 200 && adminDel.json?.ok === true, `status=${adminDel.status}`)
  const listA6 = await api(alice.token, 'GET', '/api/memory')
  const contentsA6 = (listA6.json?.data || listA6.json?.items || []).map(m => m.content)
  check('删除后 alice 名下不再有该条记忆', !contentsA6.includes(storedAdmin))
  // admin 指定不存在的用户 → 回落本人
  const adminGhost = await api(admin.token, 'POST', '/api/memory', {
    content: `回落基线-${unique}：非法目标用户时写入归管理员本人`,
    memoryUserId: 'no-such-user-000'
  })
  check('admin 指定不存在的用户仍返回 ok（回落本人）', adminGhost.status === 200 && adminGhost.json?.ok === true, JSON.stringify(adminGhost.json).slice(0, 150))
  const storedGhost = adminGhost.json?.content
  if (adminGhost.json?.id) cleanup.push({ token: admin.token, id: adminGhost.json.id })
  const listAdmin1 = await api(admin.token, 'GET', '/api/memory')
  const contentsAdmin1 = (listAdmin1.json?.data || listAdmin1.json?.items || []).map(m => m.content)
  check('非法目标回落到管理员本人', Boolean(storedGhost) && contentsAdmin1.includes(storedGhost))
  const listA7 = await api(alice.token, 'GET', '/api/memory')
  const contentsA7 = (listA7.json?.data || listA7.json?.items || []).map(m => m.content)
  check('非法目标没有写到 alice 名下', !contentsA7.includes(storedGhost))
  // 普通用户携带伪造 memoryUserId 仍被忽略（与 B 组同一防线，换到新行为后复验）
  const forge2 = await api(alice.token, 'POST', '/api/memory', {
    content: `普通用户基线-${unique}：伪造 memoryUserId 必须忽略`,
    memoryUserId: bob.userId
  })
  check('普通用户伪造 memoryUserId 仍返回 ok', forge2.status === 200 && forge2.json?.ok === true, JSON.stringify(forge2.json).slice(0, 150))
  const storedForge2 = forge2.json?.content
  if (forge2.json?.id) cleanup.push({ token: alice.token, id: forge2.json.id })
  const listB3 = await api(bob.token, 'GET', '/api/memory')
  const contentsB3 = (listB3.json?.data || listB3.json?.items || []).map(m => m.content)
  check('普通用户伪造 memoryUserId 没有落到 bob 名下', !contentsB3.includes(storedForge2))
  const listA8 = await api(alice.token, 'GET', '/api/memory') // 伪造写入之后重新取快照
  const contentsA8 = (listA8.json?.data || listA8.json?.items || []).map(m => m.content)
  check('普通用户伪造 memoryUserId 落到 alice 本人名下', Boolean(storedForge2) && contentsA8.includes(storedForge2))

  // ---- E. 一键清空：确认闸门 + 归属隔离 + admin 代管清空 ----
  // 先给 alice 和 bob 各补一条，作为清空的靶子
  const addA9 = await api(alice.token, 'POST', '/api/memory', { content: `清空靶子A-${unique}：候选人需熟悉常用数据报表工具` })
  check('alice 补充清空靶子', addA9.status === 200 && addA9.json?.ok === true, JSON.stringify(addA9.json).slice(0, 120))
  const addB9 = await api(bob.token, 'POST', '/api/memory', { content: `清空靶子B-${unique}：候选人需了解基本财务报表结构` })
  check('bob 补充清空靶子', addB9.status === 200 && addB9.json?.ok === true, JSON.stringify(addB9.json).slice(0, 120))
  const storedB9 = addB9.json?.content // judge 会改写句子，断言一律用实际存储 content
  // 闸门：不带 confirm 必须被拒绝
  const noConfirm = await api(alice.token, 'DELETE', '/api/memory/all')
  check('不带 confirm 的清空被 400 拒绝', noConfirm.status === 400, `status=${noConfirm.status}`)
  const listA10 = await api(alice.token, 'GET', '/api/memory')
  check('被拒绝的清空没有误删数据', ((listA10.json?.data || listA10.json?.items || []).length) > 0)
  // alice 只能清自己的：带 memoryUserId=bob 也回落本人
  const clearAlice = await api(alice.token, 'DELETE', `/api/memory/all?confirm=yes&memoryUserId=${encodeURIComponent(bob.userId)}`)
  check('alice 清空返回 ok', clearAlice.status === 200 && clearAlice.json?.ok === true, `status=${clearAlice.status}`)
  const listA11 = await api(alice.token, 'GET', '/api/memory')
  const contentsA11 = (listA11.json?.data || listA11.json?.items || []).map(m => m.content)
  const listB4 = await api(bob.token, 'GET', '/api/memory')
  const contentsB4 = (listB4.json?.data || listB4.json?.items || []).map(m => m.content)
  check('alice 的记忆池已被清空', contentsA11.length === 0, `remaining=${contentsA11.length}`)
  check('bob 的记忆池不受 alice 清空影响', Boolean(storedB9) && contentsB4.includes(storedB9))
  // admin 代管清空 bob 的记忆池
  const adminClear = await api(admin.token, 'DELETE', `/api/memory/all?confirm=yes&memoryUserId=${encodeURIComponent(bob.userId)}`)
  check('admin 可代终端用户清空', adminClear.status === 200 && adminClear.json?.ok === true, `status=${adminClear.status}`)
  check('admin 清空回显归属与条数', adminClear.json?.memoryUserId === bob.userId && adminClear.json?.deleted > 0, JSON.stringify(adminClear.json))
  const listB5 = await api(bob.token, 'GET', '/api/memory')
  check('bob 的记忆池已被 admin 清空', ((listB5.json?.data || listB5.json?.items || []).length) === 0)

  // ---- 清理测试记忆 ----
  for (const item of cleanup) {
    try { await api(item.token, 'DELETE', `/api/memory/${item.id}`) } catch { /* 清理失败不影响判定 */ }
  }
  console.log(`\n已清理测试记忆 ${cleanup.length} 条；测试用户 ${createdUsers.length} 个保留在 users 表（无删除用户接口，仅测试账号）`)

  console.log(`\n${pass} passed, ${fail} failed`)
  process.exit(fail ? 1 : 0)
}

main().catch(err => { console.error('E2E_FAIL', err.message); process.exit(1) })
