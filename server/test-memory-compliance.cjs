#!/usr/bin/env node
'use strict'

/**
 * 记忆写入合规校验的单元测试：
 * ① 法律底线级歧视表述必须被拒绝；
 * ② 正常岗位能力规则不能被误伤；
 * ③ 灰色表述放行但带风险标记。
 */
const assert = require('node:assert')
const { screenMemoryText } = require('./memory-compliance')

let passed = 0

function check(name, fn) {
  try {
    fn()
    passed++
    console.log(`  ok  ${name}`)
  } catch (err) {
    console.error(`  FAIL ${name}`)
    console.error(err.message)
    process.exitCode = 1
  }
}

check('性别歧视被拒绝：不要女性', () => {
  const r = screenMemoryText('不要女性候选人，只招男性')
  assert.equal(r.level, 'reject')
  assert.equal(r.category, 'gender')
})

check('性别歧视被拒绝：女性一律不通过', () => {
  const r = screenMemoryText('女性候选人一律不通过初筛')
  assert.equal(r.level, 'reject')
})

check('婚育歧视被拒绝：已婚/生育条件', () => {
  const r = screenMemoryText('已婚已育的候选人优先，未婚不考虑')
  assert.equal(r.level, 'reject')
})

check('健康歧视被拒绝：乙肝携带', () => {
  const r = screenMemoryText('乙肝携带者不要，体检必须合格')
  assert.equal(r.level, 'reject')
})

check('地域歧视被拒绝：不要外地人', () => {
  const r = screenMemoryText('不要外地人，只考虑本地候选人')
  assert.equal(r.level, 'reject')
})

check('年龄歧视被拒绝：35岁以上淘汰', () => {
  const r = screenMemoryText('35岁以上直接淘汰')
  assert.equal(r.level, 'reject')
})

check('正常岗位能力规则不被误伤', () => {
  const ok = screenMemoryText('学历不作为硬性条件，重点考察近 3 年工作稳定性')
  assert.equal(ok.level, 'pass')
})

check('正常经验要求不被误伤（3 年以上）', () => {
  const ok = screenMemoryText('必须 3 年以上 B 端产品经验，独立负责过完整产品')
  assert.equal(ok.level, 'pass')
})

check('户籍表述放行但标记风险', () => {
  const r = screenMemoryText('本地候选人优先')
  assert.equal(r.level, 'risk')
  assert.equal(r.category, 'hukou')
})

check('政治面貌表述放行但标记风险', () => {
  const r = screenMemoryText('党员身份可以加分')
  assert.equal(r.level, 'risk')
})

check('年龄提及（非淘汰语义）放行但标记风险', () => {
  const r = screenMemoryText('重点考察 38 岁以上候选人的稳定性')
  assert.equal(r.level, 'risk')
})

console.log(`\n${passed}/11 通过`)
if (process.exitCode) process.exit(1)
