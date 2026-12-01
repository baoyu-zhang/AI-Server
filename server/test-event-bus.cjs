/**
 * test-event-bus.cjs —— 手写 EventEmitter（event-bus.js）的行为测试
 *
 * npm test 第 14 项。覆盖的不是「功能能不能跑」，而是三个真实风险点：
 *   ① 异常隔离：一个监听器抛错不能打断其余监听器，也不能抛回 emit 方；
 *   ② 快照遍历：监听器在执行中 off 自己 / 新增监听器时，本次 emit 不受影响；
 *   ③ once/off 匹配：off 传原函数也要能摘掉 once 包装体（防「注册了取消不掉」）。
 * 另断言 webhook 订阅已在 bus 上挂好（run.finished / approval.pending），防止有人
 * 重构 webhook-store 时把订阅代码挪丢而测试全绿。
 */
const assert = require('node:assert')
// 数据隔离铁律（同 test-p1-fixes.cjs）：在 require 任何业务模块之前把 APP_DATA_DIR 指到 /tmp，
// webhook-store 加载时会触发 db 建表，绝不能写到正式库
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || '/tmp/test-event-bus'
const { EventEmitter, bus } = require('./event-bus')

let passed = 0
function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ✓ ${name}`)
  } catch (err) {
    console.error(`  ✗ ${name}`)
    console.error(err)
    process.exit(1)
  }
}

console.log('== A. 基础行为 ==')

check('on/emit 基本通路，参数透传', () => {
  const ee = new EventEmitter()
  const got = []
  ee.on('e1', (a, b) => got.push([a, b]))
  assert.strictEqual(ee.emit('e1', 1, 'x'), true)
  assert.deepStrictEqual(got, [[1, 'x']])
})

check('无监听器时 emit 返回 false（node:events 同语义）', () => {
  const ee = new EventEmitter()
  assert.strictEqual(ee.emit('nobody'), false)
})

check('off 移除后不再收到事件', () => {
  const ee = new EventEmitter()
  let n = 0
  const fn = () => n++
  ee.on('e', fn)
  ee.emit('e')
  ee.off('e', fn)
  ee.emit('e')
  assert.strictEqual(n, 1)
})

check('once 只触发一次，且 off(原函数) 能摘掉包装体', () => {
  const ee = new EventEmitter()
  let n = 0
  const fn = () => n++
  ee.once('e', fn)
  ee.emit('e')
  ee.emit('e')
  assert.strictEqual(n, 1, 'once 应只触发一次')
  // 再注册一个 once 并用原函数取消——取消成功后 emit 不应触发
  const fn2 = () => n++
  ee.once('e', fn2)
  ee.off('e', fn2)
  ee.emit('e')
  assert.strictEqual(n, 1, 'off(原函数) 必须能摘掉 once 包装体')
})

check('listenerCount / eventNames', () => {
  const ee = new EventEmitter()
  ee.on('a', () => {})
  ee.on('a', () => {})
  ee.on('b', () => {})
  assert.strictEqual(ee.listenerCount('a'), 2)
  assert.deepStrictEqual(ee.eventNames().sort(), ['a', 'b'])
  ee.off('a', () => {}) // 不存在的监听器：不抛、不动别人
  assert.strictEqual(ee.listenerCount('a'), 2)
})

console.log('== B. 异常隔离（本项目最看重的行为）==')

check('一个监听器抛错，其余监听器照常执行，emit 不抛', () => {
  const ee = new EventEmitter()
  let ok = 0
  ee.on('e', () => { throw new Error('订阅者炸了') })
  ee.on('e', () => ok++)
  assert.doesNotThrow(() => ee.emit('e'))
  assert.strictEqual(ok, 1, '异常不能打断后续监听器')
})

check('once 监听器抛错：包装体照样被移除，不会反复炸', () => {
  const ee = new EventEmitter()
  ee.once('e', () => { throw new Error('boom') })
  assert.doesNotThrow(() => ee.emit('e'))
  assert.strictEqual(ee.listenerCount('e'), 0, '抛错的 once 也应按约定移除')
})

console.log('== C. 快照遍历（emit 期间修改监听器列表）==')

check('监听器执行中 off 自己：同一次 emit 内的其余监听器仍执行', () => {
  const ee = new EventEmitter()
  const order = []
  const selfRemoving = () => { order.push('self'); ee.off('e', selfRemoving) }
  ee.on('e', selfRemoving)
  ee.on('e', () => order.push('after'))
  ee.emit('e')
  assert.deepStrictEqual(order, ['self', 'after'])
})

check('监听器执行中新注册监听器：本次 emit 不触发它（快照语义）', () => {
  const ee = new EventEmitter()
  let late = 0
  ee.on('e', () => ee.on('e', () => late++))
  ee.emit('e')
  assert.strictEqual(late, 0, '快照遍历不应执行注册期间新增的监听器')
  ee.emit('e')
  assert.strictEqual(late, 1, '下一次 emit 正常触发')
})

console.log('== D. 总线接线 ==')

check('进程总线已挂上两个 webhook 事件订阅（加载 webhook-store 后）', () => {
  // APP_DATA_DIR 已在文件顶部指到 /tmp，db 建表发生在临时目录，不碰正式库
  require('./webhook-store')
  assert.ok(bus.listenerCount('run.finished') >= 1, 'run.finished 缺订阅者')
  assert.ok(bus.listenerCount('approval.pending') >= 1, 'approval.pending 缺订阅者')
})

check('事件名与 node 原型属性同名时不串（Map 存储防原型链）', () => {
  const ee = new EventEmitter()
  ee.on('toString', () => {})
  assert.strictEqual(ee.listenerCount('toString'), 1)
})

console.log(`\n✅ event-bus 测试通过：${passed} 项`)
