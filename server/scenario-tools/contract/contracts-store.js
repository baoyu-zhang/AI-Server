/**
 * contracts-store.js —— 合同审查状态与最近一次审查结果的持久化（合同场景）
 *
 * ===== 这个文件的存在本身就是「架构可复制」的证据 =====
 *
 * 它是 candidates-store.js 的场景对偶：结构、并发策略、幂等语义、可见性规则
 * 全部一致，只是业务字段从 candidateId/jobId 换成 contractId/clauseId。
 *
 * 换句话说：招聘场景和合同场景各自有自己的"最小数据库"，
 * 而底座（向量库、多租户、鉴权、审计）完全共享。
 *
 * ===== 为什么存 JSON，而不是塞回向量库 =====
 * 与招聘场景同一个理由：向量库擅长"这段文字和这句话有多像"，
 * 不擅长"按状态筛选""按分数排序""整体读出 20 条"。
 * 状态与得分是关系型需求，塞进 metadata 只会让每次列表都全量扫一遍向量库。
 *
 * ===== 并发为什么需要写串行化 =====
 * Express 是并发的：两个请求同时改状态时，如果各自"读文件 → 改内存 → 写文件"，
 * 后写的那个会把先写的覆盖掉（经典 lost update）。
 * 这里的做法是：内存只有一份（cache），写操作排队（writeChain），
 * 最后用 rename 原子替换。
 *
 * 本模块不做 HTTP、不认识 express，可被脚本直接调用（评测、批量导入都靠这一点）。
 */
const fs = require('node:fs')
const path = require('node:path')

// 合同状态表也进数据卷，避免部署后演示数据被清空
const DATA_DIR = require('../../paths').PATHS.DATA_DIR
// 允许用环境变量换一份数据文件：测试脚本要跑"改状态/审查写回"这些有副作用的用例，
// 直接写正式表会把演示数据搅乱，指到临时文件上就能随便造。
const STORE_FILE = process.env.CONTRACTS_STORE_FILE || path.join(DATA_DIR, 'contracts.json')

/**
 * 状态枚举。写死成白名单有两个用处：
 *   ① 模型偶尔会自造"已签署""待付款"这类状态，白名单直接拦住；
 *   ② 前端标签颜色只能映射有限个值，状态自由发挥会让界面崩。
 *
 * 注意这套状态与招聘场景完全不同——这正是场景独立性的体现：
 * 招聘是「待筛选 → 初筛通过 → 待面试」，合同是「待审查 → 审查中 → 待法务复核 → 已放行」。
 */
const CONTRACT_STATUS = ['待审查', '审查中', '待法务复核', '需补充材料', '已放行', '已驳回']

/** 内存缓存：第一次读盘后常驻。null 表示还没加载过（注意不能用 [] 代替，那样区分不了"空表"和"没读过"） */
let cache = null
/** 写操作队列：所有落盘串成一条 Promise 链，天然避免并发覆盖 */
let writeChain = Promise.resolve()

/**
 * 读取全部合同记录（带缓存）
 * @returns {Promise<Array>}
 */
async function loadAll() {
  if (cache) return cache
  try {
    const raw = await fs.promises.readFile(STORE_FILE, 'utf8')
    const parsed = JSON.parse(raw)
    // 文件被手工改坏时不能让整个服务起不来：解析结果不合预期就当空表
    cache = Array.isArray(parsed?.contracts) ? parsed.contracts : []
  } catch (err) {
    // 首次运行时文件不存在是正常的，不算错误
    if (err.code !== 'ENOENT') console.error('[contracts] 读取失败，按空表处理：', err.message)
    cache = []
  }
  return cache
}

/**
 * 落盘：临时文件 + rename 原子替换
 * 为什么不用 writeFile 直接覆盖：进程在写入中途退出会留下半截 JSON，
 * 下次启动整个合同表就废了。rename 在同一分区上是原子操作，要么旧文件，要么新文件。
 */
function persist() {
  writeChain = writeChain
    .then(async () => {
      // 目录要按 STORE_FILE 反推，而不是固定用 DATA_DIR——测试时文件在 /tmp 下
      await fs.promises.mkdir(path.dirname(STORE_FILE), { recursive: true })
      const tmp = `${STORE_FILE}.tmp`
      const payload = JSON.stringify({ contracts: cache }, null, 2)
      await fs.promises.writeFile(tmp, payload, 'utf8')
      try {
        await fs.promises.rename(tmp, STORE_FILE)
      } catch (err) {
        // rename 覆盖已存在文件，在部分环境里会被拦：容器只读挂载、Windows 上文件被占用、
        // 以及某些安全软件/沙箱的删除保护（EPERM/EXDEV/EACCES）。
        // 这里必须退化成直接覆盖写：丢掉"原子替换"只影响极端掉电场景，
        // 而不退化的后果是"内存里改了、磁盘上没改"——重启后状态与得分全部消失。
        console.warn(`[contracts] rename 失败（${err.code || err.message}），改为直接覆盖写`)
        await fs.promises.writeFile(STORE_FILE, payload, 'utf8')
        await fs.promises.rm(tmp, { force: true }).catch(() => {})
      }
    })
    .catch(err => {
      // 落盘失败不能把异常抛给调用方：状态已经改在内存里了，
      // 抛出去会让用户看到"操作失败"，但实际内存已变，前后更不一致。记日志，下次写再补。
      console.error('[contracts] 写入失败：', err.message)
    })
  return writeChain
}

/**
 * 列表：按状态筛选，并按登录用户圈定可见范围
 * 可见性规则与向量库一致：记录带 userId 时只归本人，没带 userId 的旧记录对所有人可见。
 * userId 不传（服务端脚本、测试）时不过滤，行为与鉴权上线前完全一致。
 * @param {{status?: string, userId?: string}} [filter]
 * @returns {Promise<Array>}
 */
async function listContracts(filter = {}) {
  const all = await loadAll()
  const { status, userId } = filter || {}
  return all
    .filter(item => (!userId || !item.userId || item.userId === userId))
    .filter(item => (status ? item.status === status : true))
    .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
}

/**
 * 按 contractId 查一条（带用户可见性约束）
 * @param {string} contractId
 * @param {string} [userId]
 * @returns {Promise<object|null>}
 */
async function getContract(contractId, userId) {
  const all = await loadAll()
  return all.find(item =>
    item.contractId === contractId && (!userId || !item.userId || item.userId === userId)
  ) || null
}

/**
 * 新增或更新合同（上传合同时调用）
 *
 * 为什么是 upsert 而不是 insert：同一份合同可能先传旧版、再传修订版，
 * contractId 不变就必须合并成一条，否则列表里会出现两个"同一份合同"。
 * 语义上还顺带保证了"状态不丢"——重新上传不会把已有的"待法务复核"重置回"待审查"。
 *
 * @param {object} params
 * @param {string} params.contractId
 * @param {string} [params.name] 展示名，缺省用文件名去掉后缀
 * @param {string} [params.fileName] 最近一次上传的合同文件名
 * @param {string} [params.userId] 归属用户
 * @returns {Promise<object>} 合并后的记录
 */
async function upsertContract({ contractId, name, fileName, userId }) {
  const id = String(contractId || '').trim()
  if (!id) throw new Error('contractId 不能为空')
  const all = await loadAll()
  // 只合并"自己名下的或无主的"：别人名下的同 id 记录对当前用户必须像不存在一样
  const existing = all.find(item =>
    item.contractId === id && (!userId || !item.userId || item.userId === userId)
  )
  const now = Date.now()

  if (existing) {
    // 只更新"这次带了的字段"
    if (name) existing.name = name
    if (fileName) existing.fileName = fileName
    if (userId && !existing.userId) existing.userId = userId // 无主旧记录归当前用户收养
    existing.updatedAt = now
    await persist()
    return existing
  }

  const record = {
    contractId: id,
    userId: userId || '',
    // 展示名退回文件名（去掉后缀），至少比裸 id 好认
    name: name || String(fileName || id).replace(/\.[^.]+$/, ''),
    fileName: fileName || '',
    status: CONTRACT_STATUS[0], // 新入库一律"待审查"
    lastScore: null,
    lastVerdict: '',
    createdAt: now,
    updatedAt: now
  }
  all.push(record)
  await persist()
  return record
}

/**
 * 改状态。这是审批工具 resume 后真正执行的动作。
 * @param {string} contractId
 * @param {string} status
 * @returns {Promise<{ok: boolean, record?: object, error?: string}>}
 *   ok:false 用返回值表达而不是抛异常——审批工具的返回值会直接回填给模型，
 *   抛异常会被包成"工具执行失败"，模型看不到"为什么失败"，也就不会自我纠正。
 */
async function updateContractStatus(contractId, status, userId) {
  const id = String(contractId || '').trim()
  const next = String(status || '').trim()
  if (!id) return { ok: false, error: '缺少 contractId' }
  if (!CONTRACT_STATUS.includes(next)) {
    return { ok: false, error: `状态「${next}」不在允许范围内，只能是：${CONTRACT_STATUS.join(' / ')}` }
  }
  const all = await loadAll()
  // 只能改自己名下的：模型编一个别人名下的 contractId，这里必须像"不存在"一样拒绝
  const record = all.find(item =>
    item.contractId === id && (!userId || !item.userId || item.userId === userId)
  )
  // 只允许改已登记的合同：否则模型凭空编一个 id 就能往表里塞脏数据
  if (!record) return { ok: false, error: `合同「${id}」不存在，请先上传该合同` }
  if (record.status === next) {
    // 幂等：重复 resume、或用户重复说同一句，都不该产生一次"变更"
    return { ok: true, record, unchanged: true }
  }
  const from = record.status
  record.status = next
  record.updatedAt = Date.now()
  await persist()
  return { ok: true, record, from }
}

/**
 * 记录最近一次审查结果（审查工具调用成功后写回）
 * 只存结论不存明细：明细在当轮的 tool-result 里，存下来会让 JSON 迅速膨胀，且没有查询场景。
 * @param {string} contractId
 * @param {{score: number, verdict: string}} result
 */
async function recordReview(contractId, { score, verdict } = {}, userId) {
  const id = String(contractId || '').trim()
  if (!id) return null
  const all = await loadAll()
  let record = all.find(item =>
    item.contractId === id && (!userId || !item.userId || item.userId === userId)
  )
  if (!record) {
    // 没登记过也要留痕：审查能跑通说明合同确实在库里，只是可能是直接调 API 入的库
    record = {
      contractId: id,
      userId: userId || '',
      name: id,
      fileName: '',
      status: CONTRACT_STATUS[0],
      createdAt: Date.now(),
      updatedAt: Date.now()
    }
    all.push(record)
  } else if (userId && !record.userId) {
    record.userId = userId // 无主旧记录顺带收养
  }
  if (typeof score === 'number') record.lastScore = score
  if (verdict) record.lastVerdict = verdict
  record.reviewedAt = Date.now()
  record.updatedAt = Date.now()
  await persist()
  return record
}

module.exports = {
  CONTRACT_STATUS,
  listContracts,
  getContract,
  upsertContract,
  updateContractStatus,
  recordReview
}
