/**
 * 一次性实测脚本：验证本地 embedding 模型（bge-small-zh-v1.5）对"一句话事实"这种
 * 极短中文文本的语义区分能力。
 *
 * 为什么必须实测而不是靠直觉：
 * 语义去重方案成不成立，取决于 embedding 能不能把
 *   ①同义改写 → 判为重复（该合并）
 *   ②不同事实 → 判为不重复（不能误删）
 * 如果"用户叫小明"和"用户叫小红"的余弦相似度也很高，那语义去重就会误伤，
 * 方案本身就得推翻。文档里写的成本估算必须建立在这个实测结论上。
 */
const path = require('path')
// 本脚本放在 server/eval/ 下，.env 在 server/ 根目录，往上一级找
require('dotenv').config({ path: path.join(__dirname, '..', '.env') })
const { pipeline, env } = require('@xenova/transformers')

env.remoteHost = process.env.HF_ENDPOINT || 'https://hf-mirror.com/'
const MODEL = process.env.EMBEDDING_MODEL || 'Xenova/bge-small-zh-v1.5'

// 余弦相似度：模型输出已 L2 归一化，所以点积就是余弦
function cos(a, b) {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i] * b[i]
  return s
}

const GROUPS = [
  {
    name: '① 同义改写（应判重复）',
    pairs: [
      ['用户叫小明', '用户的名字是小明'],
      ['用户对花生过敏', '用户对花生有严重过敏反应'],
      ['回答请简洁一点', '回答尽量简短，不要长篇']
    ]
  },
  {
    name: '② 不同事实（绝不能误判重复）',
    pairs: [
      ['用户叫小明', '用户叫小红'],
      ['用户喜欢花生', '用户讨厌花生'],
      ['用户是高级前端工程师', '用户是产品经理'],
      ['用户对花生过敏', '用户对坚果过敏']
    ]
  },
  {
    name: '③ 主题相近但事实不同（最危险的一档）',
    pairs: [
      ['用户用微信支付', '用户用支付宝支付'],
      ['用户周一开会', '用户周五开会'],
      ['用户职位是前端工程师', '用户职位是后端工程师']
    ]
  }
]

async function main() {
  console.log(`⏳ 加载模型：${MODEL}（首次运行需下载）`)
  const extractor = await pipeline('feature-extraction', MODEL)
  const embed = async (t) => {
    const out = await extractor(t, { pooling: 'mean', normalize: true })
    return Array.from(out.data)
  }

  const all = []
  for (const g of GROUPS) for (const p of g.pairs) all.push(...p)
  const vecs = {}
  for (const t of new Set(all)) vecs[t] = await embed(t)
  console.log(`✅ 向量维度：${vecs[all[0]].length}\n`)

  const rows = []
  for (const g of GROUPS) {
    console.log(g.name)
    for (const [a, b] of g.pairs) {
      const s = cos(vecs[a], vecs[b])
      rows.push({ group: g.name, a, b, s })
      console.log(`  ${s.toFixed(4)}  「${a}」  ↔  「${b}」`)
    }
    console.log('')
  }

  // 阈值可行性：存在 t 使得 ①组全部 >= t 且 ②③组全部 < t
  // 即需要 max(②③) < min(①)。两组分数区间一旦交叠，就不存在这样的 t。
  const g1 = rows.filter(r => r.group.startsWith('①')).map(r => r.s)
  const g2 = rows.filter(r => r.group.startsWith('②')).map(r => r.s)
  const g3 = rows.filter(r => r.group.startsWith('③')).map(r => r.s)
  const min1 = Math.min(...g1), max2 = Math.max(...g2), max3 = Math.max(...g3)
  const otherMax = Math.max(max2, max3)

  console.log('===== 阈值可行性 =====')
  console.log(`① 同义组分数区间：${min1.toFixed(4)} ~ ${Math.max(...g1).toFixed(4)}`)
  console.log(`② 不同事实组分数区间：${Math.min(...g2).toFixed(4)} ~ ${max2.toFixed(4)}`)
  console.log(`③ 主题相近组分数区间：${Math.min(...g3).toFixed(4)} ~ ${max3.toFixed(4)}`)
  console.log(`\n需要满足 t <= ${min1.toFixed(4)} 且 t > ${otherMax.toFixed(4)}`)
  const feasible = otherMax < min1
  if (feasible) {
    const mid = (min1 + otherMax) / 2
    console.log(`可行 ✅ 建议阈值取中点：${mid.toFixed(4)}`)
    console.log(`\n按该阈值：`)
    for (const r of rows) {
      const dup = r.s >= mid
      const should = r.group.startsWith('①')
      console.log(`  ${dup === should ? '✓' : '✗'} ${dup ? '判重复' : '判不重'}  ${r.s.toFixed(4)}  ${r.a} ↔ ${r.b}`)
    }
  } else {
    console.log('\n结论：❌ 不存在可行阈值——两组分数区间交叠。')
    console.log('      典型反例：「用户周一开会」↔「用户周五开会」= ' +
      `${(rows.find(r => r.a.includes('周一')) || { s: 0 }).s.toFixed(4)}` +
      '，比真同义的「用户对花生过敏」↔「用户对花生有严重过敏反应」还高。')
    console.log('      原因：极短中文事实句的相似度主要由"句式模板 + 主题词"决定，')
    console.log('      而非"语义是否等价"；只要句式相同，即使关键事实相反也会拿到高分。')
    console.log('      ⇒ 纯向量阈值去重会误删不同事实，不能单独作为去重判据。')
    console.log('      ⇒ 必须采用 Mem0 的两步法：embedding 只做候选粗筛（召回 top-K），')
    console.log('         最终 ADD/UPDATE/NOOP 判定交给 LLM。')
  }
}

main().catch(e => { console.error('实测失败：', e.message); process.exit(1) })
