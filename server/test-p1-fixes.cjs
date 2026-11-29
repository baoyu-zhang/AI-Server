/**
 * test-p1-fixes.cjs —— 交付前实测坐实的 4 个 P1 缺陷的回归测试（不碰正式数据）
 *
 * 背景（2026-11-29 交付就绪度审查，四个都有动态实测证据，不是静态猜测）：
 *   ① 备份漏场景数据：FULL_ROOT_FILES 手写清单漏 contracts.json/orders.json，
 *      恢复即丢整个场景的业务状态。修法：清单由 scenario-registry.getPersistenceFiles()
 *      统一导出（全场景并集），backup/restore 双向复用。
 *   ② 同 runId 重放重复计费：model_usage 无 run_id 唯一约束，saveUsage 裸 INSERT，
 *      同 runId 写两次配额 SUM 翻倍。修法：迁移 v7 清历史重复 + 建唯一索引，
 *      saveUsage 改 UPSERT。
 *   ③ Webhook SSRF 部分放行：[::ffff:127.0.0.1]、localhost.、metadata.google.internal、
 *      2130706433 都能通过旧校验。修法：net.BlockList + 变体归一化 + fail closed。
 *   ④ restore 先删 WAL 再拷贝：拷贝失败丢未 checkpoint 事务且不进回滚分支。
 *      修法：拷贝 → 验副本 → 原子替换 → 最后删 WAL；失败带 phase 标记。
 *
 * 数据隔离：本文件在 require 任何业务模块之前先把 APP_DATA_DIR 指到 /tmp。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-p1-fixes'
delete process.env.WEBHOOK_ALLOW_PRIVATE   // SSRF 测试必须走生产路径，绝不能开着测试后门

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const { execFileSync } = require('node:child_process')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

const DATA_DIR = process.env.APP_DATA_DIR
fs.rmSync(DATA_DIR, { recursive: true, force: true })
fs.mkdirSync(DATA_DIR, { recursive: true })

// db.js 必须第一个 require：建表 + 迁移（v7 会建 run_id 唯一索引）都发生在加载时
const db = require('./db')

console.log('【1】备份清单由场景注册表导出：三个场景的业务文件全进备份')
const { getPersistenceFiles } = require('./scenario-registry')
const files = getPersistenceFiles()
check('清单是全场景并集（candidates/contracts/orders）',
  ['candidates.json', 'contracts.json', 'orders.json'].every(f => files.includes(f)),
  `实际：${files.join(', ')}`)

// 环境变量覆盖的存储文件也按 basename 计入
process.env.ORDERS_STORE_FILE = '/tmp/somewhere/else/my-orders.json'
check('环境变量覆盖后的存储文件按 basename 计入',
  getPersistenceFiles().includes('my-orders.json'))
delete process.env.ORDERS_STORE_FILE

const { backupNow, FULL_ROOT_FILES } = require('./backup')
check('backup 的 FULL_ROOT_FILES 与注册表清单一致',
  ['tenants.json', '.tenant-secret', '.image-secret'].every(f => FULL_ROOT_FILES.includes(f)) &&
  ['candidates.json', 'contracts.json', 'orders.json'].every(f => FULL_ROOT_FILES.includes(f)))

// 造出两个新场景的业务文件 + 打包，验证归档里真的有它们
fs.writeFileSync(path.join(DATA_DIR, 'contracts.json'), JSON.stringify({ contracts: [{ id: 'c1', score: 88 }] }))
fs.writeFileSync(path.join(DATA_DIR, 'orders.json'), JSON.stringify({ orders: [{ id: 'o1', amountCents: 9900 }] }))
const bk = backupNow('p1test')
check('backupNow 成功', bk.ok && !!bk.archive, bk.error || bk.archiveError || '')
if (bk.archive) {
  const listing = execFileSync('tar', ['-tzf', bk.archive], { encoding: 'utf8' })
  const names = listing.trim().split('\n').map(n => n.trim().replace(/\/$/, ''))
  check('归档含 contracts.json', names.includes('contracts.json'), `实际根条目：${names.filter(n => !n.includes('/')).join(', ')}`)
  check('归档含 orders.json', names.includes('orders.json'))
}

console.log('【2】同 runId 重放不重复计费')
const { saveUsage, listUsage, sumUsage } = require('./usage-store')
const uid = 'u-p1-billing'
db.prepare("INSERT OR IGNORE INTO users (id, username, password_hash, role, created_at) VALUES (?, 'p1test', 'x', 'user', ?)")
  .run(uid, Date.now())
const usageArgs = {
  threadId: 't-p1', runId: 'run-p1-SAME', userId: uid, model: 'test-model',
  usage: { inputTokens: 1000, outputTokens: 500, totalTokens: 1500 }, steps: 1
}
saveUsage(usageArgs)
saveUsage(usageArgs)  // 客户端重试 / resume 后 finally 再跑一次
const rows = db.prepare('SELECT run_id, total_tokens FROM model_usage WHERE run_id = ?').all('run-p1-SAME')
check('同 runId 只落一条', rows.length === 1, `实际 ${rows.length} 条`)
check('token 不翻倍（1500）', rows[0] && rows[0].total_tokens === 1500, `实际 ${rows[0]?.total_tokens}`)
check('sumUsage 汇总不翻倍', sumUsage(uid).totals.inputTokens === 1000, `实际 ${sumUsage(uid).totals.inputTokens}`)

// 唯一索引兜底：绕过 saveUsage 直接 INSERT 重复也必须被索引拦住
let dupBlocked = false
try {
  db.prepare(`INSERT INTO model_usage (thread_id, run_id, user_id, model, input_tokens, output_tokens, total_tokens, steps, created_at)
              VALUES ('t', 'run-p1-SAME', ?, 'm', 0, 0, 0, 1, ?)`).run(uid, Date.now())
} catch { dupBlocked = true }
check('run_id 唯一索引存在并生效', dupBlocked, '直接 INSERT 重复 run_id 竟然成功了')

console.log('【3】Webhook SSRF：变体写法逐个拦，公网地址放行')
const { addWebhook } = require('./webhook-store')
// 之前实测放行的三个 + 常见变体，全部必须拦截
const mustBlock = [
  'http://[::ffff:127.0.0.1]/hook',            // IPv4 映射 IPv6（实测放行）
  'http://localhost./hook',                    // 尾点域名（实测放行）
  'http://metadata.google.internal/computeMetadata/v1/',  // 云元数据（实测放行）
  'http://2130706433/hook',                    // 32 位十进制整数 = 127.0.0.1
  'http://0x7f000001/hook',                    // 十六进制整数
  'http://017700000001/hook',                  // 八进制整数
  'http://0x7f.0.0.1/hook',                    // 混进制分段
  'http://127.0.0.1.nip.io/hook',              // 内网解析域名
  'http://127.1/hook',                         // inet_aton 少段写法
  'http://169.254.169.254/latest/meta-data/',  // 链路本地 / 云元数据
  'http://10.1.2.3/hook',
  'http://192.168.1.1/hook',
  'http://172.16.0.5/hook',
  'http://[::1]/hook',
  'http://fe80::1/hook'.replace('fe80::1', '[fe80::1]'),
  'http://[fc00::1]/hook',                     // v6 唯一本地
  'http://foo.localhost/hook',
  'http://nas.local/hook',
  'http://100.64.0.9/hook',                    // CGNAT 段
  'http://[0:0:0:0:0:0:0:1]/hook'              // 全展开的 v6 回环
]
for (const u of mustBlock) {
  let blocked = false
  try { addWebhook(uid, u, ['run.finished']) } catch { blocked = true }
  check(`拦截 ${u}`, blocked)
}
const mustPass = [
  'https://example.com/hook',
  'https://hooks.example-service.io/webhook/abc123',
  'http://8.8.8.8/hook'   // 公网 IP 字面量应放行（不是内网段）
]
for (const u of mustPass) {
  let passedOk = false
  try { addWebhook(uid, u, ['run.finished']); passedOk = true } catch (e) { /* 记录失败原因 */ }
  check(`放行 ${u}`, passedOk)
}

console.log('【4】restore：拷贝失败目标纹丝不动，WAL 不再被先删')
const { replaceWith, inspectDb } = require('./restore')
const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p1-restore-'))
// 造一个「正式库现场」：主文件 + 一份模拟的 WAL（旧实现会先把 WAL 删掉再拷贝）
const target = path.join(workDir, 'target.db')
fs.writeFileSync(target, 'TARGET-ORIGINAL-CONTENT')
fs.writeFileSync(target + '-wal', 'WAL-WITH-UNSENT-TRANSACTIONS')
let threw = false
try { replaceWith(target, path.join(workDir, 'definitely-missing-src.db')) } catch { threw = true }
check('源不存在时抛错', threw)
check('拷贝失败目标未被改动',
  fs.readFileSync(target, 'utf8') === 'TARGET-ORIGINAL-CONTENT')
check('拷贝失败 WAL 未被删（修复前这里已丢）',
  fs.existsSync(target + '-wal') && fs.readFileSync(target + '-wal', 'utf8') === 'WAL-WITH-UNSENT-TRANSACTIONS')

// 成功路径：合法副本覆盖目标 + WAL 被清
const { DatabaseSync } = require('node:sqlite')
const srcDb = path.join(workDir, 'src-good.db')
{
  const c = new DatabaseSync(srcDb)
  c.exec('CREATE TABLE users (id TEXT PRIMARY KEY); CREATE TABLE threads (id TEXT PRIMARY KEY);')
  c.exec("INSERT INTO users VALUES ('x1'); INSERT INTO threads VALUES ('t1');")
  c.close()
}
replaceWith(target, srcDb)
const after = inspectDb(target)
check('成功替换后目标库体检通过', after.ok, after.error || '')
check('成功替换后旧 WAL 已清理',
  !fs.existsSync(target + '-wal') && !fs.existsSync(target + '-shm'))
// 副本损坏时（拷出来的不是库）目标也不该被碰
const badSrc = path.join(workDir, 'src-corrupt.db')
fs.writeFileSync(badSrc, 'THIS IS NOT A SQLITE DATABASE')
let corruptThrew = false
try { replaceWith(target, badSrc) } catch { corruptThrew = true }
check('副本损坏时抛错', corruptThrew)
check('副本损坏目标仍是好库', inspectDb(target).ok)
fs.rmSync(workDir, { recursive: true, force: true })

console.log(`\n═══ 结果：${passed} 通过 / ${failed} 失败 ═══`)
process.exit(failed ? 1 : 0)
