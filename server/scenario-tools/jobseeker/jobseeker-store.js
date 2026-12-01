/**
 * jobseeker-store.js —— 求职场景的业务状态（诊断 / 改写草稿 / 题目集 / 练习记录）
 *
 * ===== 为什么四张表放同一个 JSON 文件 =====
 * 这是"先自己用"的规模：一个人、几份简历、几百道题。拆四个文件只会多四处
 * 原子写和备份清单。等真要多人用时，按 userId 分片或换 SQLite 都是局部改动。
 *
 * ===== 为什么不塞回向量库 =====
 * 向量库擅长"这段和那句像不像"，不擅长"列出我上次出的那套题"。
 * 草稿、题目、练习记录是典型的按 id 查询 + 按时间倒序列表，关系型需求。
 *
 * ===== 并发与落盘 =====
 * 与 candidates-store.js 同款：内存一份 + 写串行化 + 临时文件 rename。
 * 两个工具并行落库时不会互相覆盖；rename 失败退化为覆盖写（宁可丢原子性，
 * 也不能出现"内存改了、磁盘没改"的假成功）。
 *
 * ===== 数据隔离 =====
 * 每条记录带 userId；读取时"自己的 + 无主旧数据"可见，userId 为空不过滤
 * （评测脚本直接调用时用）。这条口径必须与 rag-vector 的 visibilityFilter 一致。
 */
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DATA_DIR = require('../../paths').PATHS.DATA_DIR
const STORE_FILE = process.env.JOBSEEKER_STORE_FILE || path.join(DATA_DIR, 'jobseeker.json')

const EMPTY = () => ({ diagnoses: [], drafts: [], questionSets: [], practices: [] })
const KINDS = new Set(Object.keys(EMPTY()))

let cache = null
let writeChain = Promise.resolve()

function visible(record, userId) {
  if (!userId) return true
  return !record.userId || record.userId === userId
}

function assertKind(kind) {
  if (!KINDS.has(kind)) throw new Error(`未知的记录类型：${kind}`)
}

function shortId() {
  return Date.now().toString(36) + crypto.randomBytes(2).toString('hex')
}

async function loadAll() {
  if (cache) return cache
  try {
    const parsed = JSON.parse(await fs.promises.readFile(STORE_FILE, 'utf8'))
    cache = EMPTY()
    for (const key of Object.keys(cache)) {
      if (Array.isArray(parsed?.[key])) cache[key] = parsed[key]
    }
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[jobseeker] 读取失败，按空表处理：', err.message)
    cache = EMPTY()
  }
  return cache
}

function persist() {
  writeChain = writeChain
    .then(async () => {
      await fs.promises.mkdir(path.dirname(STORE_FILE), { recursive: true })
      const tmp = `${STORE_FILE}.tmp`
      const payload = JSON.stringify(cache, null, 2)
      await fs.promises.writeFile(tmp, payload, 'utf8')
      try {
        await fs.promises.rename(tmp, STORE_FILE)
      } catch (err) {
        console.warn(`[jobseeker] rename 失败（${err.code || err.message}），改为直接覆盖写`)
        await fs.promises.writeFile(STORE_FILE, payload, 'utf8')
        await fs.promises.rm(tmp, { force: true }).catch(() => {})
      }
    })
    .catch(err => console.error('[jobseeker] 写入失败：', err.message))
  return writeChain
}

/** 写入一条记录并按时间倒序返回新表；调用方只拿到 id，不碰 cache */
async function insert(kind, record, userId) {
  const all = await loadAll()
  const row = { id: shortId(), userId: userId || '', createdAt: Date.now(), ...record }
  all[kind].push(row)
  all[kind].sort((a, b) => b.createdAt - a.createdAt)
  await persist()
  return row
}

function list(kind, userId, filter = {}) {
  return loadAll().then(all => all[kind].filter(row => {
    if (!visible(row, userId)) return false
    for (const [key, value] of Object.entries(filter)) {
      if (value && row[key] !== value) return false
    }
    return true
  }))
}

function get(kind, id, userId) {
  return loadAll().then(all => {
    const row = all[kind].find(item => item.id === id)
    return row && visible(row, userId) ? row : null
  })
}

/**
 * 删除一条记录。userId 非空时只能删自己的，无主旧数据沿用"可见即可删"口径。
 * 找不到或越权返回 false，不抛错——前端按"已删除（0 条）"处理即可，
 * 不把"本来就没了"和"删不动"混成 500。
 */
async function remove(kind, id, userId) {
  assertKind(kind)
  const all = await loadAll()
  const index = all[kind].findIndex(row => row.id === id && visible(row, userId))
  if (index < 0) return false
  all[kind].splice(index, 1)
  await persist()
  return true
}

/** 清空某一类记录，返回实际删除条数。 */
async function clear(kind, userId) {
  assertKind(kind)
  const all = await loadAll()
  const kept = all[kind].filter(row => !visible(row, userId))
  const deleted = all[kind].length - kept.length
  if (!deleted) return 0
  all[kind] = kept
  await persist()
  return deleted
}

/** 一键清空四类业务记录；上传的简历/JD 和聊天会话不在这里，绝不顺手删。 */
async function clearAll(userId) {
  const all = await loadAll()
  let deleted = 0
  for (const kind of KINDS) {
    const kept = all[kind].filter(row => !visible(row, userId))
    deleted += all[kind].length - kept.length
    all[kind] = kept
  }
  if (deleted) await persist()
  return deleted
}

// ---- 诊断 ----
const addDiagnosis = (data, userId) => insert('diagnoses', data, userId)
const listDiagnoses = (userId, filter) => list('diagnoses', userId, filter)
const getDiagnosis = (id, userId) => get('diagnoses', id, userId)

// ---- 改写草稿 ----
const addDraft = (data, userId) => insert('drafts', data, userId)
const listDrafts = (userId, filter) => list('drafts', userId, filter)
const getDraft = (id, userId) => get('drafts', id, userId)

// ---- 题目集 ----
const addQuestionSet = (data, userId) => insert('questionSets', data, userId)
const listQuestionSets = (userId, filter) => list('questionSets', userId, filter)
const getQuestionSet = (id, userId) => get('questionSets', id, userId)

// ---- 练习记录 ----
const addPractice = (data, userId) => insert('practices', data, userId)
const listPractices = (userId, filter) => list('practices', userId, filter)

/** 仅供测试：清空缓存，让它下次从临时文件重读 */
function resetCacheForTest() {
  cache = null
  writeChain = Promise.resolve()
}

module.exports = {
  STORE_FILE,
  KINDS,
  addDiagnosis, listDiagnoses, getDiagnosis,
  addDraft, listDrafts, getDraft,
  addQuestionSet, listQuestionSets, getQuestionSet,
  addPractice, listPractices,
  remove, clear, clearAll,
  resetCacheForTest
}
