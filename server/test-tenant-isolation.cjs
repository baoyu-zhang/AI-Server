/**
 * test-tenant-isolation.cjs —— 阶段 1 租户隔离验证
 *
 * 跑法：node test-tenant-isolation.cjs
 *
 * 验证四件事，任何一条失败都必须回滚阶段 1：
 *   ① 默认租户（无上下文）看到的还是原来的 app.db——往里写一条，用原生连接能读到；
 *   ② 两个租户各自写一条用户，互相读不到（分库隔离的核心）；
 *   ③ 默认库里看不到租户写的用户，租户库里也看不到默认库的用户；
 *   ④ 未注册租户抛错、已停用租户抛错——防止拼错 id 静默落到空库。
 *
 * 全部数据写在 os.tmpdir() 下的独立目录，绝不碰正式库。
 * 必须在 require db/tenant 之前设好 APP_DB_FILE / APP_DATA_DIR——
 * paths.js 在模块加载时就固定了路径，晚设无效。
 */
const path = require('node:path')
const fs = require('node:fs')
const os = require('node:os')

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tenant-iso-'))
process.env.APP_DB_FILE = path.join(TMP, 'app.db')
process.env.APP_DATA_DIR = path.join(TMP, 'data')

const tenant = require('./tenant')
const db = require('./db')

let pass = 0
let fail = 0
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ✅ ${name}`) }
  else { fail++; console.log(`  ❌ ${name}${detail ? ' — ' + detail : ''}`) }
}

async function main() {
  console.log(`测试目录：${TMP}`)
  console.log('\n[1] 默认库 = 原 app.db，行为不变')
  const defaultFile = require('./paths').PATHS.DB_FILE
  check('默认租户库路径就是 APP_DB_FILE', defaultFile === process.env.APP_DB_FILE, defaultFile)
  db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
    .run('u-default', 'default-user', 'x', Date.now())
  const defaultCount = db.prepare('SELECT COUNT(*) AS n FROM users').get().n
  check('默认库写入后能读到', defaultCount === 1, `实际 ${defaultCount}`)
  // 用一条全新的原生连接直连同一个文件——证明 Proxy 没偷偷改库
  const { DatabaseSync } = require('node:sqlite')
  const raw = new DatabaseSync(defaultFile)
  const rawCount = raw.prepare('SELECT COUNT(*) AS n FROM users').get().n
  raw.close()
  check('原生连接直读同一文件（无代理）也能看到', rawCount === 1, `实际 ${rawCount}`)

  console.log('\n[2] 注册两个租户并各自写入')
  const a = tenant.createTenant({ id: 'acme', name: 'Acme 公司' })
  const b = tenant.createTenant({ id: 'beta', name: 'Beta 公司' })
  check('两个租户注册成功', a.id === 'acme' && b.id === 'beta')
  check('租户注册表落盘', fs.existsSync(tenant.REGISTRY_FILE))

  const now = Date.now()
  await tenant.runWithTenant('acme', async () => {
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run('u-acme', 'acme-user', 'x', now)
  })
  await tenant.runWithTenant('beta', async () => {
    db.prepare('INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)')
      .run('u-beta', 'beta-user', 'x', now)
  })

  console.log('\n[3] 跨租户不可见')
  const acmeUsers = await tenant.runWithTenant('acme', async () =>
    db.prepare('SELECT id FROM users').all().map(r => r.id))
  const betaUsers = await tenant.runWithTenant('beta', async () =>
    db.prepare('SELECT id FROM users').all().map(r => r.id))
  const defaultUsers = db.prepare('SELECT id FROM users').all().map(r => r.id)
  check('acme 只看到自己的用户', acmeUsers.length === 1 && acmeUsers[0] === 'u-acme', JSON.stringify(acmeUsers))
  check('beta 只看到自己的用户', betaUsers.length === 1 && betaUsers[0] === 'u-beta', JSON.stringify(betaUsers))
  check('默认库只看到自己的用户', defaultUsers.length === 1 && defaultUsers[0] === 'u-default', JSON.stringify(defaultUsers))
  check('acme 的库文件独立存在', fs.existsSync(tenant.tenantDbFile('acme')), tenant.tenantDbFile('acme'))
  check('beta 的库文件独立存在', fs.existsSync(tenant.tenantDbFile('beta')), tenant.tenantDbFile('beta'))

  console.log('\n[4] 异步链穿透（await / setTimeout 后仍是同一租户）')
  await tenant.runWithTenant('acme', async () => {
    await new Promise(r => setTimeout(r, 5))
    const ids = db.prepare('SELECT id FROM users').all().map(r => r.id)
    check('setTimeout 之后仍是 acme 库', ids.length === 1 && ids[0] === 'u-acme', JSON.stringify(ids))
  })
  const afterScope = db.prepare('SELECT id FROM users').all().map(r => r.id)
  check('作用域结束后回到默认库', afterScope.length === 1 && afterScope[0] === 'u-default', JSON.stringify(afterScope))

  console.log('\n[5] 未注册 / 停用租户必须报错，不能静默落空库')
  let unregisteredThrew = false
  try { await tenant.runWithTenant('ghost', async () => db.prepare('SELECT 1').get()) }
  catch { unregisteredThrew = true }
  check('未注册租户抛错', unregisteredThrew)

  tenant.setTenantStatus('beta', 'disabled')
  // 已打开的库连接会复用，所以停用的拒绝要在「新开连接」的租户上验证
  let disabledThrew = false
  try { await tenant.runWithTenant('beta', async () => db.prepare('SELECT 1').get()) }
  catch { disabledThrew = true }
  check('停用租户被 runWithTenant 拒绝', disabledThrew)

  let badIdThrew = false
  try { tenant.createTenant({ id: '../escape' }) } catch { badIdThrew = true }
  check('路径穿越 id 被拒绝', badIdThrew)

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  if (fail > 0) process.exitCode = 1
}

main().catch(err => { console.error('测试异常：', err); process.exitCode = 1 })
