/* global describe, it, expect */
/**
 * rag-vector.js 里的 BM25 单测（方案里叫 rag-bm25.js，实际实现内嵌在 rag-vector.js）。
 * 只测纯函数 tokenize / bm25Search，不初始化向量库、不加载 embedding 模型、不联网。
 */
const { tokenize, bm25Search } = require('../rag-vector')

/** 按 getBm25Index 的真实结构手工造索引（不读 Vectra 文件） */
function buildIndex(docs) {
  const df = new Map()
  let total = 0
  const prepared = docs.map((d, i) => {
    const tokens = tokenize(d.content)
    const tf = new Map()
    for (const t of tokens) tf.set(t, (tf.get(t) || 0) + 1)
    total += tokens.length
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1)
    return {
      id: d.id || `d${i}`,
      content: d.content,
      fileName: d.fileName || 'test.pdf',
      chunkIndex: i,
      tf,
      len: tokens.length,
      meta: d.meta || {}
    }
  })
  return { docs: prepared, df, avgdl: prepared.length ? total / prepared.length : 0 }
}

const INDEX = buildIndex([
  { content: '候选人熟悉 Node.js 后端开发，Express 中间件顺序很重要', meta: { docType: 'resume', userId: 'u-1' } },
  { content: 'Node.js 事件循环与 Streams 背压是高频面试题', meta: { docType: 'jd', userId: 'u-2' } },
  { content: '协作办公平台品牌色 4A90E5，组件规范见附件', meta: { docType: 'jd' } },
  // 旧语料的「无主」是 userId 字段根本不存在（matchesFilter 的 null 语义），不是显式 null 值
  { content: '姓名性别籍贯学历工作经验，精通 HTML5 CSS3', meta: { docType: 'resume' } }
])

describe('rag-vector.js / 中文友好分词', () => {
  it('连续汉字切 bigram，不切单字', () => {
    expect(tokenize('候选人')).toEqual(['候选', '选人'])
    expect(tokenize('的')).toEqual([])
  })

  it('英文与数字串整体保留，不拆字母', () => {
    expect(tokenize('Node.js GPT-4 4A90E5')).toEqual(['node.js', 'gpt-4', '4a90e5'])
  })

  it('大小写归一，空输入返回空数组', () => {
    expect(tokenize('EXPRESS')).toEqual(['express'])
    expect(tokenize('')).toEqual([])
    expect(tokenize(null)).toEqual([])
  })
})

describe('rag-vector.js / BM25 打分与过滤', () => {
  it('查询命中时按分数降序返回', () => {
    const hits = bm25Search(INDEX, 'Node.js 中间件', 5)
    expect(hits.length).toBeGreaterThan(0)
    expect(hits[0].content).toMatch(/Node\.js/)
    for (let i = 1; i < hits.length; i++) expect(hits[i - 1].score).toBeGreaterThanOrEqual(hits[i].score)
  })

  it('topK 限制生效', () => {
    expect(bm25Search(INDEX, 'Node.js', 1)).toHaveLength(1)
  })

  it('filter 精确匹配在打分前生效（$and / $or 语义）', () => {
    const onlyJd = bm25Search(INDEX, '事件循环', 5, { docType: 'jd' })
    expect(onlyJd.every(h => h.fileName === 'test.pdf')).toBe(true)
    expect(onlyJd.some(h => h.content.includes('事件循环'))).toBe(true)
    expect(bm25Search(INDEX, 'Node.js', 5, { $and: [{ docType: 'resume' }, { userId: 'u-1' }] })).toHaveLength(1)
    expect(bm25Search(INDEX, 'Node.js', 5, { $or: [{ userId: 'u-2' }, { docType: 'resume' }] }).length).toBeGreaterThanOrEqual(1)
  })

  it('userId 可见性：有主片段只归本人，无主旧语料对所有人可见', () => {
    const u1 = bm25Search(INDEX, 'Node.js', 5, undefined, 'u-1')
    expect(u1.every(h => !h.content.includes('事件循环'))).toBe(true)
    const u2 = bm25Search(INDEX, 'Node.js', 5, undefined, 'u-2')
    expect(u2.some(h => h.content.includes('事件循环'))).toBe(true)
    // 无主简历片段（meta.userId 缺失）对两个用户都可见
    const legacy = bm25Search(INDEX, 'HTML5', 5, undefined, 'u-1')
    expect(legacy).toHaveLength(1)
  })

  it('userId 为空时不过滤，与鉴权上线前行为一致', () => {
    const all = bm25Search(INDEX, 'Node.js', 5, undefined, '')
    expect(all.some(h => h.content.includes('事件循环'))).toBe(true)
  })

  it('查询词无命中返回空数组，不抛异常', () => {
    expect(bm25Search(INDEX, '量子纠缠 区块链', 5)).toEqual([])
    expect(bm25Search(buildIndex([]), 'anything', 5)).toEqual([])
  })

  it('返回片段带 fileName / chunkIndex，引用定位能直接用', () => {
    const hit = bm25Search(INDEX, '品牌色', 1)[0]
    expect(hit.fileName).toBe('test.pdf')
    expect(typeof hit.chunkIndex).toBe('number')
  })
})
