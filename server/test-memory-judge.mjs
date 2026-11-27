/**
 * test-memory-judge.mjs —— 真实调 LLM 验证记忆判定（需要 DEEPSEEK_API_KEY）
 *
 * 为什么单独一个文件而不是并进 test-memory.cjs：
 * 存储层是同步纯逻辑，可以离线跑；判定层必须调模型（花钱、要网络）。
 * 分开才能让日常回归保持"不花钱、秒级"。
 *
 * 验证三组最容易判错的场景（每组都是实测中最容易出错的）：
 *   ① 措辞不同的同义改写 → 必须判 UPDATE（不是 ADD，否则两条重复记忆并存）
 *   ② 话题相近但事实相反 → 必须判 ADD（不是 UPDATE，否则会把正确事实删掉）
 *   ③ 已有记忆完整覆盖 → 应该判 NOOP
 *
 * 运行：node test-memory-judge.mjs
 */
import { createRequire } from 'node:module'
const require = createRequire(import.meta.url)

const { judgeMemory, extractFacts } = require('./memory-judge.js')

let pass = 0
let fail = 0
function check(name, actual, expected) {
  const ok = actual === expected
  if (ok) { pass++; console.log(`  ✓ ${name}`) }
  else { fail++; console.log(`  ✗ ${name}\n      期望：${expected}\n      实际：${actual}`) }
}
function section(title) { console.log(`\n===== ${title} =====`) }

async function main() {
  console.log('模型：' + require('./memory-judge.js').modelId)

  section('① 同义改写、无新信息 → NOOP（已完整覆盖）')
  const r1 = await judgeMemory('用户的名字是小明', [{ id: 5, content: '用户叫小明' }])
  console.log(`  判定：${r1.operation} / 理由：${r1.reason} / importance=${r1.importance} / category=${r1.category}`)
  check('判为 NOOP', r1.operation, 'NOOP')
  check('不设 targetId', r1.targetId, null)

  section('①b 同一件事但补充了新信息 → UPDATE')
  const r1b = await judgeMemory('用户叫小明，用 TypeScript 写代码', [{ id: 5, content: '用户叫小明' }])
  console.log(`  判定：${r1b.operation} / 理由：${r1b.reason} / content=${r1b.content}`)
  check('判为 UPDATE', r1b.operation, 'UPDATE')
  check('targetId 指向旧记忆', r1b.targetId, 5)

  section('①c 事实被修正 → UPDATE（旧记忆要被取代）')
  const r1c = await judgeMemory('用户现在在上海工作', [{ id: 9, content: '用户在北京工作' }])
  console.log(`  判定：${r1c.operation} / 理由：${r1c.reason} / content=${r1c.content}`)
  check('判为 UPDATE', r1c.operation, 'UPDATE')
  check('targetId 指向旧记忆', r1c.targetId, 9)

  section('② 话题相近但事实相反 → ADD')
  const r2 = await judgeMemory('用户周五开会', [{ id: 8, content: '用户周一开会' }])
  console.log(`  判定：${r2.operation} / 理由：${r2.reason}`)
  check('判为 ADD', r2.operation, 'ADD')
  check('不设 targetId', r2.targetId, null)

  section('③ 已有记忆完整覆盖 → NOOP')
  const r3 = await judgeMemory('用户叫小明', [{ id: 5, content: '用户叫小明' }])
  console.log(`  判定：${r3.operation} / 理由：${r3.reason}`)
  check('判为 NOOP', r3.operation, 'NOOP')

  section('④ 无候选 → ADD')
  const r4 = await judgeMemory('用户正在学 TypeScript', [])
  console.log(`  判定：${r4.operation} / importance=${r4.importance} / category=${r4.category}`)
  check('判为 ADD', r4.operation, 'ADD')

  section('⑤ 硬约束要归 constraint 且高重要性')
  const r5 = await judgeMemory('用户对花生过敏', [])
  console.log(`  判定：${r5.operation} / importance=${r5.importance} / category=${r5.category}`)
  check('归为 constraint', r5.category, 'constraint')
  check('重要性 ≥ 80', r5.importance >= 80, true)

  section('⑥ 事实抽取：只抽稳定事实，不抽临时状态')
  const r6 = await extractFacts('我叫张三，是前端工程师。现在我打开了一个网页，稍后回复你。')
  console.log('  抽取结果：', JSON.stringify(r6.facts, null, 2))
  check('抽到事实', (r6.facts || []).length >= 1, true)
  check('没有抽到临时状态', (r6.facts || []).every(f => !f.content.includes('网页')), true)

  console.log(`\n===== 结果：${pass} 通过 / ${fail} 失败 =====`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch(err => {
  console.error('\n测试异常：', err)
  process.exit(1)
})
