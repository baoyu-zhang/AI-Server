'use strict'

/**
 * P0 记忆止血回归：结构化任务 Prompt 不能被当成「用户事实」抽进记忆库。
 */
const assert = require('node:assert/strict')
const { isInstructionLike, instructionSignalCount, pickTurnText } = require('./memory-auto')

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

console.log(`\n${pass}/${pass} 通过`)
