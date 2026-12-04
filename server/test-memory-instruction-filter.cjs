'use strict'

/**
 * P0 记忆止血回归：结构化任务 Prompt 不能被当成「用户事实」抽进记忆库。
 */
const assert = require('node:assert/strict')
const { isInstructionLike, instructionSignalCount, pickTurnText, isQueryLike } = require('./memory-auto')

let pass = 0
function check(name, fn) {
  fn()
  pass++
  console.log('  ok  ' + name)
}

const pilotPrompt = `你是「高级 Java 工程师」岗位的简历初筛助手。请只根据下面给出的岗位 JD 与候选人简历做评估。

严格要求：
1. 只输出一个 JSON 对象，不要输出 Markdown 代码块，不要输出解释性前后缀；
2. score 为 0-100 的整数；recommendation 只能是 advance / hold / reject；
3. strengths、risks、interviewQuestions 各为字符串数组，每项不超过 40 字；
4. summary 不超过 80 字。

===== 岗位 JD =====
...`

check('试点 Prompt 被识别为指令性文本', () => {
  assert.equal(isInstructionLike(pilotPrompt), true)
  assert.ok(instructionSignalCount(pilotPrompt) >= 2)
})

check('真实用户偏好不会被误判', () => {
  assert.equal(isInstructionLike('我以后回答都简短一点，不要超过 40 字'), false)
  assert.equal(isInstructionLike('我们这个岗位硬性要求 5 年以上 Java'), false)
  assert.equal(isInstructionLike('我叫小明，做 HR 的'), false)
})

check('pickTurnText 仍能取到最后一条 user 文本', () => {
  const got = pickTurnText([
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '你好，请问需要什么' },
    { role: 'user', content: pilotPrompt }
  ])
  assert.equal(got.userText, pilotPrompt)
  assert.equal(got.assistantText, '你好，请问需要什么')
})

// 知识库场景：拿假设条件提问，不能写成用户事实
check('假设问句被识别为查询条件', () => {
  assert.equal(isQueryLike('我入职3年，今年请了10天病假，还能休几天年假？'), true)
  assert.equal(isQueryLike('我加班调休后一直没休，多久会过期？'), true)
  assert.equal(isQueryLike('我是总监级，出差住宿标准是多少？'), true)
  assert.equal(isQueryLike('假设我入职2年，年假应该怎么算'), true)
  assert.equal(isQueryLike('例如我请了10天病假，还能休几天年假'), true)
})

check('真实陈述不会被误判为提问', () => {
  assert.equal(isQueryLike('我叫小明，做 HR 的'), false)
  assert.equal(isQueryLike('我以后回答都简短一点，不要超过 40 字'), false)
  assert.equal(isQueryLike('我们这个岗位硬性要求 5 年以上 Java'), false)
  assert.equal(isQueryLike('我在星河人才做招聘，负责 Java 岗位初筛'), false)
})

console.log(`\n${pass}/${pass} 通过`)
