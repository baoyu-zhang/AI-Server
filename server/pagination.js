/**
 * pagination.js —— 分页参数解析与页元信息（纯函数，无 HTTP / 无 db 依赖）
 *
 * ===== 为什么抽成公共模块 =====
 * /api/audit、/api/admin/audit、/api/candidates 三处都要分页，参数校验规则必须一致：
 * 页码从 1 起、pageSize 有上限（防 ?pageSize=999999 一次拉爆）、非法输入回默认值。
 * 散在各路由里写 Math.min/Math.max，迟早出现三处口径不一致。
 *
 * ===== 分页方案的选择：page/pageSize 偏移分页，而不是游标 =====
 * 偏移分页（LIMIT/OFFSET）：实现简单、能跳页、total 好算；代价是深翻页时
 * OFFSET 越扫越多——本项目的量级（审计几百条、候选人几十条）完全够用。
 * 游标分页（ WHERE id < 上页末尾 ）：翻页稳定不受插入影响，但不能跳页、
 * total 要单独算。审计/候选人这种「按时间倒序 + 低频写入 + 量小」的列表，
 * 偏移分页是更合适的选择；真正高频写入的 feed 场景才需要游标。
 * 这个取舍本身就是要能在面试里讲清的点（见总档 8.13 N27-05）。
 *
 * ===== 稳定性：排序必须带 tiebreaker =====
 * OFFSET 分页的隐含前提是「两次查询的顺序完全一致」。只按 created_at 排序时，
 * 同一毫秒的多条记录顺序在两次查询间可能不同（SQLite 不保证稳定性），
 * 表现为翻页时丢一条、重一条。所以所有分页查询的 ORDER BY 必须是
 * 「时间戳 DESC, 主键 DESC」双键——主键做 tiebreaker 后顺序才唯一确定。
 */

/** 默认每页条数与上限。上限防恶意 ?pageSize=10^9：一次查询把内存和带宽打满 */
const DEFAULT_PAGE_SIZE = 20
const MAX_PAGE_SIZE = 100

/**
 * 解析并夹紧分页参数。
 * @param {object} query req.query（Express 5 起是 getter，这里只做读访问）
 * @param {{defaultSize?: number, maxSize?: number}} [opts]
 * @returns {{page: number, pageSize: number, offset: number}}
 *   page 从 1 起；pageSize 夹在 [1, maxSize]；offset = (page-1)*pageSize。
 */
function parsePageQuery(query = {}, opts = {}) {
  const maxSize = opts.maxSize || MAX_PAGE_SIZE
  const defaultSize = opts.defaultSize || DEFAULT_PAGE_SIZE

  // Number('') 是 0、Number(undefined) 是 NaN——都要回默认值，而不是当成合法值
  const rawPage = Number(query.page)
  const rawSize = Number(query.pageSize)

  const page = Number.isFinite(rawPage) && rawPage >= 1 ? Math.floor(rawPage) : 1
  // clamp：下限 1（pageSize=0 会让 LIMIT 0 返回空页，语义混乱），上限 maxSize
  const pageSize = Number.isFinite(rawSize) && rawSize >= 1
    ? Math.min(Math.floor(rawSize), maxSize)
    : Math.min(defaultSize, maxSize)

  return { page, pageSize, offset: (page - 1) * pageSize }
}

/**
 * 由 total 反推页元信息。
 * @param {number} total 全部记录数（COUNT(*) 的结果）
 * @param {number} page 当前页（1 起）
 * @param {number} pageSize 每页条数（须已夹紧，直接传 parsePageQuery 的结果）
 * @returns {{page, pageSize, total, totalPages, hasMore}}
 *   totalPages=0 表示没有数据；hasMore 按「还有下一页」而非「不满一页」判定，
 *   前端据此决定要不要渲染「下一页」按钮。
 */
function pageMeta(total, page, pageSize) {
  const safeTotal = Math.max(0, Math.floor(Number(total) || 0))
  const totalPages = Math.ceil(safeTotal / pageSize)
  return {
    page,
    pageSize,
    total: safeTotal,
    totalPages,
    hasMore: page < totalPages
  }
}

module.exports = { parsePageQuery, pageMeta, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE }
