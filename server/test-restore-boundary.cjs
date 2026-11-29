/**
 * test-restore-boundary.cjs —— 恢复流程的边界安全测试（不碰正式数据）
 *
 * 为什么专门测这里：
 * restore 是「拿外部文件往生产目录写」的高危动作。路径穿越、伪造文件名、
 * 半成品备份如果被接受，破坏力远大于普通 bug。verifyBackup 是只读体检入口，
 * 恢复前必然先过它，所以守住它的白名单等于守住第一道门。
 *
 * 怎么保证不碰正式库：
 * 只调用 verifyBackup 的「非法输入 + 不存在文件」分支，这些分支在打开任何数据库之前返回。
 * 不传合法备份文件名，因此绝不会触发 restoreBackup 的写盘路径。
 */
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-restore-boundary'

const restore = require('./restore')

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log(`  ✓ ${name}`) }
  else { failed++; console.log(`  ✗ ${name}${detail ? ' — ' + detail : ''}`) }
}

console.log('【1】文件名白名单：路径穿越必须被拒')
const traversal = [
  '../app.db',
  '..%2Fapp.db',
  '/etc/passwd',
  'subdir/app-20260101-000000.db',
  '..\\app-20260101-000000.db',
  'app-20260101-000000.db/../x.db'
]
for (const name of traversal) {
  const r = restore.verifyBackup(name)
  check(`拒绝 ${name}`, r.ok === false && /非法|不符合白名单|缺少/.test(r.error || ''), r.error)
}

console.log('\n【2】空值与非字符串必须返回失败而不是抛异常')
for (const bad of ['', null, undefined, 123, {}, []]) {
  let r
  let threw = false
  try { r = restore.verifyBackup(bad) } catch (_) { threw = true }
  check(`安全处理 ${JSON.stringify(bad)}`, !threw && r && r.ok === false, threw ? '抛异常了' : JSON.stringify(r))
}

console.log('\n【3】合法命名但文件不存在：返回失败而不是崩溃')
const missing = 'app-20991231-235959-does-not-exist.db'
const r = restore.verifyBackup(missing)
check('不存在的备份返回 ok:false', r.ok === false, JSON.stringify(r))
check('错误信息可读', typeof r.error === 'string' && r.error.length > 0, JSON.stringify(r))

console.log('\n【4】归档判定只认 .tar.gz 后缀')
check('.db 不是整卷归档', restore.isFullArchive('app-20260101-000000.db') === false)
check('.db.tar.gz 是整卷归档', restore.isFullArchive('app-20260101-000000.tar.gz') === true)
check('普通 .gz 不算归档', restore.isFullArchive('random.gz') === false)

console.log(`\n${'='.repeat(50)}`)
console.log(`结果：${passed} 通过 / ${failed} 失败`)
console.log('='.repeat(50))
process.exitCode = failed ? 1 : 0
