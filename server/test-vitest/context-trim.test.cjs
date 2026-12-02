/* global describe, it, expect */
/**
 * chat-core.js / trimMessages 不变量测试。
 *
 * 这里刻意不断言"具体删了哪条"——Phase 3 会把一级 shift 换成四级优先级裁剪，
 * 只断言无论怎么裁都不能破的契约：入参不变、最近 user 在、tool 成对、不删空。
 * Phase 3 完成后另加 P0 锚点专项测试。
 */
const { trimMessages, countMessagesToken, LANGUAGE_INSTRUCTION } = require('../chat-core')

function longHistory() {
  const filler = '候选人简历原文，个人资料姓名性别籍贯学历工作经验，精通 HTML5 CSS3。'.repeat(45)
  return [
    { role: 'user', content: '1+1=' },
    { role: 'assistant', content: '1 + 1 = 2', toolCalls: [{ id: 'c1' }] },
    { role: 'tool', toolCallId: 'c1', content: '计算结果：1 + 1 = 2' },
    { role: 'user', content: '今天周几' },
    { role: 'assistant', content: '今天是周一', toolCalls: [{ id: 'c2' }] },
    { role: 'tool', toolCallId: 'c2', content: '2026/12/02' },
    { role: 'user', content: `分析这份简历：${filler}` },
    { role: 'assistant', content: `画像：${filler}`, toolCalls: [{ id: 'c3' }] },
    { role: 'tool', toolCallId: 'c3', content: `片段：${filler}` },
    { role: 'user', content: '之前的计算结果是什么' },
    { role: 'assistant', content: '是 2' },
    { role: 'user', content: '谢谢' }
  ]
}

describe('chat-core.js / token 统计', () => {
  it('数组 content 按文本拼，不出现 [object Object]', () => {
    const msgs = [{ role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'text', text: 'world' }] }]
    expect(countMessagesToken(msgs)).toBeLessThan(50)
    expect(countMessagesToken(msgs)).toBeGreaterThan(countMessagesToken([{ role: 'user', content: 'hello' }]))
  })

  it('空消息数组统计为 0', () => {
    expect(countMessagesToken([])).toBe(0)
  })
})

describe('chat-core.js / trimMessages 不变量', () => {
  const history = longHistory()

  it('不修改入参（structuredClone 承诺）', () => {
    const before = JSON.stringify(history)
    trimMessages(history, 200)
    expect(JSON.stringify(history)).toBe(before)
  })

  it('未超限时不裁剪，isTrimmed=false、droppedCount=0', () => {
    const got = trimMessages(history, 1_000_000)
    expect(got.isTrimmed).toBe(false)
    expect(got.droppedCount).toBe(0)
    expect(got.trimmedMessages).toHaveLength(history.length)
  })

  it('超限时确实裁剪，droppedCount 等于长度差', () => {
    const got = trimMessages(history, 200)
    expect(got.isTrimmed).toBe(true)
    expect(got.droppedCount).toBe(history.length - got.trimmedMessages.length)
    expect(got.droppedCount).toBeGreaterThan(0)
  })

  it('最近一条 user 提问永不丢', () => {
    const got = trimMessages(history, 200)
    expect(got.trimmedMessages.at(-1)).toMatchObject({ role: 'user', content: '谢谢' })
  })

  it('裁剪后不留下孤立 tool 结果', () => {
    const got = trimMessages(history, 300)
    const callIds = new Set()
    for (const m of got.trimmedMessages) {
      if (m.role === 'assistant' && Array.isArray(m.toolCalls)) for (const c of m.toolCalls) callIds.add(c.id)
    }
    const orphans = got.trimmedMessages.filter(m => m.role === 'tool' && !callIds.has(m.toolCallId))
    expect(orphans).toEqual([])
  })

  it('宁可超预算也不把对话删空（至少保留 10 条）', () => {
    const giant = Array.from({ length: 30 }, (_, i) => ({ role: 'user', content: `${i}`.repeat(500) }))
    const got = trimMessages(giant, 1)
    expect(got.trimmedMessages.length).toBeGreaterThanOrEqual(10)
  })

})

describe('chat-core.js / Phase 3 四级优先级', () => {
  const big = '内容 '.repeat(120) // 每条约 100 token

  function tieredHistory() {
    return [
      { role: 'system', content: `可选背景：${big}` }, // 0 → P3，最老的 system
      { role: 'system', content: '最后一条系统硬约束' }, // 1 → P3 但保留最后一条
      { role: 'user', content: `很早以前的问题：${big}` }, // 2 → P1
      { role: 'assistant', content: `很早以前的回答：${big}` }, // 3 → P1
      { role: 'assistant', content: '低分检索', toolCalls: [{ id: 'rag-low' }] }, // 4
      { role: 'tool', toolCallId: 'rag-low', content: `【片段1】相关度：0.050\n来源：a.pdf\n${big}` }, // 5 → P2 低分
      { role: 'assistant', content: '高分检索', toolCalls: [{ id: 'rag-high' }] }, // 6
      { role: 'tool', toolCallId: 'rag-high', content: `【片段1】相关度：0.900\n来源：b.pdf\n${big}` }, // 7 → P2 高分
      { role: 'assistant', content: '声明计划', toolCalls: [{ id: 'plan-1', name: 'planSteps' }] }, // 8 → P0 配对
      { role: 'tool', toolCallId: 'plan-1', content: '当前步骤：查询天气' }, // 9 → P0
      { role: 'user', content: '第一轮' }, // 10
      { role: 'assistant', content: '回答一' }, // 11
      { role: 'user', content: '第二轮' }, // 12
      { role: 'assistant', content: '回答二' }, // 13
      { role: 'user', content: '第三轮' }, // 14
      { role: 'assistant', content: '回答三' }, // 15
      { role: 'user', content: '第四轮' }, // 16
      { role: 'assistant', content: '回答四' }, // 17
      { role: 'user', content: '最新问题' } // 18 → P0
    ]
  }

  it('P3：先删最老的可选 system，但保留最后一条 system', () => {
    const msgs = tieredHistory()
    const got = trimMessages(msgs, 1200)
    expect(got.droppedByTier.p3).toBeGreaterThanOrEqual(1)
    expect(got.trimmedMessages.some(m => m.content === '最后一条系统硬约束')).toBe(true)
  })

  it('P2：低分 RAG 结果比高分先删', () => {
    const got = trimMessages(tieredHistory(), 1200)
    const stillLow = got.trimmedMessages.some(m => String(m.content).includes('相关度：0.050'))
    const stillHigh = got.trimmedMessages.some(m => String(m.content).includes('相关度：0.900'))
    if (stillLow || stillHigh) {
      // 若只删了一个，必须是低分那个先走
      expect(stillLow === false || stillHigh === false).toBe(true)
    }
    expect(got.droppedByTier.p2).toBeGreaterThanOrEqual(1)
  })

  it('P1：最老历史在 P3/P2 耗尽后才动', () => {
    // 1200 时 P3+P2 删完就够了；把预算压到 900 才会动到 P1
    const got = trimMessages(tieredHistory(), 900)
    expect(got.droppedByTier.p3).toBe(1)
    expect(got.droppedByTier.p2).toBe(2)
    expect(got.droppedByTier.p1).toBeGreaterThanOrEqual(1)
  })

  it('P0：最近 3 轮 user 与最后一条 assistant 永不删', () => {
    const got = trimMessages(tieredHistory(), 1200)
    const texts = got.trimmedMessages.map(m => String(m.content || ''))
    for (const t of ['第二轮', '第三轮', '第四轮', '最新问题', '回答四']) {
      expect(texts).toContain(t)
    }
  })

  it('P0：planSteps 当前步骤与它配对的 assistant 永不删', () => {
    const got = trimMessages(tieredHistory(), 1200)
    expect(got.trimmedMessages.some(m => String(m.content).includes('当前步骤：查询天气'))).toBe(true)
    expect(got.trimmedMessages.some(m => String(m.content) === '声明计划')).toBe(true)
  })

  it('droppedByTier 合计等于 droppedCount', () => {
    const got = trimMessages(tieredHistory(), 1200)
    const sum = got.droppedByTier.p3 + got.droppedByTier.p2 + got.droppedByTier.p1
    expect(sum).toBe(got.droppedCount)
  })

  it('P0 本身超预算时宁可超限，也不删硬锚点', () => {
    const msgs = [
      ...Array.from({ length: 12 }, (_, i) => ({ role: 'user', content: `${i}`.repeat(10) })),
      // 必须放在尾部才属于「最近 3 轮 user」这个 P0 锚点
      { role: 'user', content: '唯一问题' },
      { role: 'assistant', content: '唯一回答' }
    ]
    const got = trimMessages(msgs, 1)
    expect(got.trimmedMessages.some(m => m.content === '唯一问题')).toBe(true)
    expect(got.trimmedMessages.length).toBeGreaterThanOrEqual(10)
  })

  it('四级裁剪后仍无孤立 tool 结果', () => {
    const got = trimMessages(tieredHistory(), 1200)
    const ids = new Set()
    for (const m of got.trimmedMessages) {
      if (m.role === 'assistant' && Array.isArray(m.toolCalls)) for (const c of m.toolCalls) ids.add(c.id)
    }
    expect(got.trimmedMessages.filter(m => m.role === 'tool' && !ids.has(m.toolCallId))).toEqual([])
  })
})

describe('chat-core.js / 语言约束', () => {
  it('常驻指令要求思考过程和回答都用中文', () => {
    expect(LANGUAGE_INSTRUCTION).toContain('思考过程')
    expect(LANGUAGE_INSTRUCTION).toContain('最终回答')
    expect(LANGUAGE_INSTRUCTION).toContain('用中文')
  })

  it('术语保留原文，不硬译', () => {
    expect(LANGUAGE_INSTRUCTION).toContain('保留原文')
  })
})
