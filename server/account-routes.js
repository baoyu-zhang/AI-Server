/**
 * account-routes.js —— P2「产品化」账号自助与管理接口
 *
 * ===== 为什么单独做成一个 Router =====
 * 这六个接口都挂在全局鉴权 app.use(requireAuth) 之后，且都只以 req.user 为身份来源。
 * 打包成一个 express.Router() 后，主线程接线只需在 index.js 加两行
 * （顶部 require + 全局鉴权之后一句 app.use('/api', accountRouter)），
 * 不必把六个 app.xxx 散着插进巨型 index.js，也不必改任何一个既有路由。
 * 另一个好处：Router 是纯路由集合、不依赖 index.js 里的任何闭包变量，
 * 可以单独挂到一个最小 Express 实例上写验收测试。
 *
 * ===== 响应风格 =====
 * 与项目其它接口一致：成功 {ok:true, ...}，失败 {error:'中文'}，并配对应 HTTP 状态码。
 *
 * ===== 安全铁律（下面每个 handler 都遵守） =====
 * ① 身份只认全局鉴权注入的 req.user.userId，任何接口都不读 body / query 里的 userId，
 *    导出接口更是完全忽略外部传入的 userId——从根上掐断「导出别人数据」的越权路径；
 * ② 所有 SQL 参数化，:id / :threadId 这类不可信输入只作为占位符参数传给 prepare，
 *    绝不拼进 SQL 字符串（顺带连 SQL 注入一起挡住）；
 * ③ 管理接口的角色校验写在 Router 内部（index.js 的 requireAdmin 未导出，不能依赖它）：
 *    role === 'admin' 且 authType === 'session'，任一不满足返回 403 JSON；禁止操作自己；
 * ④ 改密码 / 停用 / 删除 / 导出这类敏感动作都写审计（recordAudit），便于事后追溯。
 *
 * ===== 关于文档接口（重要） =====
 * /api/documents 与 /api/documents/delete 仍归 index.js（主线程负责改），
 * 本文件刻意不实现，避免与 index.js 里的同名路由冲突。
 * 向量层的 fileId 能力由 rag-vector.js 提供，见《P2后端-接线说明.md》。
 */
const express = require('express')
const db = require('./db')
const { hashPassword, verifyPassword } = require('./auth') // 复用同一套 scrypt 哈希/校验，不另写一份
const { recordAudit } = require('./audit')
const {
  listMemories, listActiveMemories, deleteMemory, addMemory, getMemory, forgetMemory,
  decayFactor, MEMORY_CAP, deleteByUser
} = require('./memory-store') // 记忆读写直接复用现成函数
const { writeFactWithJudgement } = require('./memory-write') // 手动写入也走判定，避免重复
const { screenMemoryText } = require('./memory-compliance') // 写入前的法律底线校验（招聘歧视等）
const { resolveMemoryUserId: resolveMemoryUserIdBase } = require('./memory-identity') // 记忆归属解析（admin 可指定终端用户，三重校验有独立单测）
const { reconcileIndex, deleteMemoryVector, deleteMemoryVectors, getMemoryIndexStats } = require('./memory-vector') // 记忆向量索引对账（补建存量记忆的向量）
const { deleteThread, exportUserData } = require('./threads-store') // 会话删除/数据导出收口在 store 层

const accountRouter = express.Router()

/**
 * 解析本次记忆操作的实际归属用户。
 *
 * ===== 为什么记忆端点要开这个口子（对安全铁律①的显式例外） =====
 * 文件头「身份只认 req.user.userId」的铁律仍然成立——本 Router 其它接口一律如此。
 * 记忆管理是唯一的例外，原因：客户系统（服务端集成）拿管理员 API Key 接进来后，
 * 需要替「终端用户」管理记忆池（帮面试官写入岗位规则、离职时清理其记忆）。
 * 如果记忆端点只认调用方本人，客户每个终端用户就得各发一把 Key，接入成本不可接受。
 *
 * ===== 安全边界（与 AG-UI 链路同一套逻辑，抽在 memory-identity.js） =====
 * ① 只有 role=admin 的调用方可以指定 memoryUserId（body 或 query），普通用户传了也忽略；
 * ② 目标必须真实存在于 users 表（user_memory 有外键约束）；
 * ③ 不合法时一律回落调用方本人，非法值不会把读写引到别人头上。
 * 所有记忆端点的读写都以此函数结果为准；审计始终记录真实调用方（req.user）。
 *
 * @param {object} req Express 请求
 * @returns {number|string} 记忆读写的归属用户 ID
 */
function resolveMemoryUser(req) {
  const requested = req.body?.memoryUserId ?? req.query?.memoryUserId
  return resolveMemoryUserIdBase({
    role: req.user?.role,
    requested: typeof requested === 'string' ? requested : undefined,
    callerUserId: req.user.userId,
    findUserById: id => db.prepare('SELECT id FROM users WHERE id = ?').get(id)
  })
}

// ---------------------------------------------------------------------------
// 1) 修改密码：校验旧密码 → 校验新密码长度 → 写新哈希 → 撤销其它 session
// ---------------------------------------------------------------------------
accountRouter.post('/account/password', (req, res) => {
  try {
    // 身份只认 req.user，绝不采信 body 里可能伪造的 userId
    const userId = req.user.userId
    const oldPassword = String(req.body?.oldPassword ?? '')
    const newPassword = String(req.body?.newPassword ?? '')

    // 新密码长度先判：纯内存校验、不查库，放最前面最省；至少 8 位是产品化后的下限
    if (newPassword.length < 8) {
      return res.status(400).json({ error: '新密码至少 8 位' })
    }

    // 取当前哈希校验旧密码。verifyPassword / hashPassword 复用 auth.js：
    // scrypt 参数与存储格式都只有一处定义，避免两处实现漂移导致「改完登不进去」
    const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(userId)
    if (!row) return res.status(404).json({ error: '用户不存在' })
    if (!verifyPassword(oldPassword, row.password_hash)) {
      return res.status(400).json({ error: '原密码不正确' })
    }

    // 覆盖写新哈希：只动 password_hash 一列，用户名 / 角色 / 停用状态都不碰
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?')
      .run(hashPassword(newPassword), userId)

    // 撤销该用户「其它」session，保留本次请求用的 token：
    // 其它设备/标签页立即被挤下线要重新登录，而当前页面不掉线——这正是改密码的预期行为。
    // 两条 SQL 都参数化；token 取自服务端注入的 req.user.token，不是用户输入。
    const currentToken = req.user.token
    if (currentToken) {
      // session 登录：按 user_id 删，用 token <> ? 排除当前这一个
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(userId, currentToken)
    } else {
      // API Key 登录没有可保留的 session token（req.user.token 为 null）：
      // 若直接套上面那条，SQLite 里 token <> NULL 恒不为真、一条都删不掉，
      // 会留下「用 key 改了密码、旧浏览器登录态还活着」的半吊子状态，所以这里撤全部 session
      db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId)
    }

    recordAudit({
      userId, actor: req.user.username, action: 'account.password_change',
      target: req.user.username, detail: { otherSessionsRevoked: true }, ip: req.ip
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('修改密码失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 2) 导出个人数据：JSON 文件下载（Content-Disposition: attachment）
// ---------------------------------------------------------------------------
accountRouter.get('/account/export', (req, res) => {
  try {
    // 只用 req.user.userId：body / query 里的 userId 一概不读，
    // 前端就算伪造 {userId:'别人的id'} 也只会导出自己的数据
    const data = exportUserData(req.user.userId)
    // 数据已在内存里成型，此时再写审计不会污染本次导出内容（快照已取完）
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'account.export',
      target: req.user.username, ip: req.ip
    })

    // 文件名只用纯 ASCII 时间戳：不把 username 拼进响应头，防特殊字符造成头注入
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    res.setHeader('Content-Type', 'application/json; charset=utf-8')
    // attachment 让浏览器当作文件下载，而不是在标签页里直接渲染一大坨 JSON
    res.setHeader('Content-Disposition', `attachment; filename="account-export-${stamp}.json"`)
    // 手写 stringify 并带缩进：下载下来就是可读的格式化 JSON，人能直接打开核对
    res.send(JSON.stringify(data, null, 2))
  } catch (err) {
    console.error('导出账号数据失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3) 长期记忆：列表
// ---------------------------------------------------------------------------
accountRouter.get('/memory', async (req, res) => {
  try {
    const memoryUserId = resolveMemoryUser(req)
    // 只返回"有效记忆"（未被新事实取代的）。
    // 原因：被取代的旧记忆已经不再注入模型，用户在管理界面看到它、
    // 又不能删（它只是被标记），会困惑。让界面只显示真正生效的那批更一致。
    // 需要看历史时用 includeSuperseded=true（管理/审计场景）。
    const data = listActiveMemories(memoryUserId)

    // ===== 索引体检：把"什么时候该调 reindex"这个判断交给系统，而不是让用户猜 =====
    // 记忆向量索引是"可重建的缓存"，SQLite 才是事实来源。两者条数对不上意味着：
    //   索引少了 → 那些记忆检索召回不到（只能走降级路径按重要性选取）；
    //   索引多了 → 召回了库里已经不存在的记录，LLM 判定会拿到"查无实据"的候选。
    // 典型触发场景：① 记忆功能上线前写入的存量记忆（那时还没有独立索引目录）；
    //   ② 换机器部署 / 备份只带了 .db 没带 vector-index 目录；
    //   ③ 手工删过索引目录。
    // 这里把差值直接告诉前端，用户点一下"重建索引"即可，不需要知道 reindex 这个接口。
    let indexTotal = 0
    let indexOutOfSync = false
    let indexRebuildCount = 0
    try {
      const stats = await getMemoryIndexStats()
      indexTotal = stats.byUser[memoryUserId] || 0
      indexOutOfSync = indexTotal !== data.length
      // 自愈次数是进程级健康指标：它增长说明索引文件被写坏过，
      // 而索引损坏的唯一原因是并发写没被挡住（见 memory-vector.js 的串行队列）。
      // 正常情况下长期为 0。
      indexRebuildCount = stats.rebuildCount || 0
    } catch (err) {
      // 体检失败不影响列表本身：列表是从 SQLite 读的，永远可信。
      // 索引体检只是附加信息，拿不到就当"不知道"，不报错也不谎报一致。
      console.warn('[account] 记忆索引体检失败：', err.message)
    }

    res.json({ ok: true, data, indexTotal, dbTotal: data.length, indexOutOfSync, indexRebuildCount })
  } catch (err) {
    console.error('读取记忆失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3a) 长期记忆：统计（分层分布 / 容量 / 衰减档）——给「记忆管理」界面与 SDK stats
// ---------------------------------------------------------------------------
accountRouter.get('/memory/stats', async (req, res) => {
  try {
    const data = listActiveMemories(resolveMemoryUser(req))
    const byCategory = {}
    for (const m of data) byCategory[m.category || 'fact'] = (byCategory[m.category || 'fact'] || 0) + 1
    const decay = { recent: 0, mid: 0, aging: 0, stale: 0 }
    for (const m of data) {
      const f = decayFactor(m)
      if (f >= 1.5) decay.recent++
      else if (f >= 1) decay.mid++
      else if (f >= 0.6) decay.aging++
      else decay.stale++
    }
    res.json({
      ok: true,
      total: data.length,
      cap: MEMORY_CAP,
      byCategory,
      decay,
      coreCount: data.filter(m => ['identity', 'constraint'].includes(m.category)).length
    })
  } catch (err) {
    console.error('读取记忆统计失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3b) 长期记忆：手动写入（走 judge 判定，去重 + 冲突取代）
// ---------------------------------------------------------------------------
// 与自动抽取共用 writeFactWithJudgement，保证「同一件事不会存两遍」。
// 客户系统可通过 SDK client.memory.add() 显式写入业务规则。
accountRouter.post('/memory', async (req, res) => {
  try {
    const memoryUserId = resolveMemoryUser(req)
    const content = String(req.body?.content || '').trim()
    if (!content) return res.status(400).json({ error: 'content 不能为空' })
    if (content.length > 200) return res.status(400).json({ error: 'content 不能超过 200 字' })
    // 合规前置：长期记忆会跨会话持续生效，歧视性表述一旦写入会被逐轮放大。
    // 这里拒绝法律底线级内容；灰色表述放行但带 risk 信息供界面提示与审计。
    const compliance = screenMemoryText(content)
    if (compliance.level === 'reject') {
      recordAudit({
        userId: req.user.userId, actor: req.user.username, action: 'account.memory_add_rejected',
        target: content.slice(0, 80), ip: req.ip,
        detail: { category: compliance.category, matched: compliance.matched, memoryUserId }
      })
      return res.status(422).json({ error: compliance.message, compliance })
    }
    // 分类与重要性交给 judgeMemory 统一判定，避免手动写入绕过去重/冲突规则
    const result = await writeFactWithJudgement(memoryUserId, content, { source: 'manual' })
    // ok:false 在 writeFactWithJudgement 里表示 NOOP（去重/已被覆盖），不是服务端错误
    if (!result.ok && result.operation === 'SKIP') return res.status(500).json({ error: '写入失败' })
    if (result.ok) {
      recordAudit({
        userId: req.user.userId, actor: req.user.username,
        action: compliance.level === 'risk' ? 'account.memory_add_risk' : 'account.memory_add',
        target: String(result.id || content).slice(0, 80), ip: req.ip,
        detail: {
          ...(compliance.level === 'risk'
            ? { riskCategory: compliance.category, matched: compliance.matched }
            : {}),
          memoryUserId // 归属与调用方不同时（admin 代终端用户写入），审计里可追溯
        }
      })
    }
    res.json({ ok: true, compliance, memoryUserId, ...result })
  } catch (err) {
    console.error('写入记忆失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3c) 长期记忆：修改单条（内容/重要性/分类）
// ---------------------------------------------------------------------------
// 删除旧条目 + 写入新条目（保留原 id 不可变语义，用 supersede 关联）。
// 走 addMemory 而不是直接 UPDATE，是为了让重要性与分类重新过一遍校验。
accountRouter.patch('/memory/:id', (req, res) => {
  try {
    const memoryUserId = resolveMemoryUser(req)
    const actorUserId = req.user.userId // 审计始终记真实调用方，与归属分离
    const old = getMemory(memoryUserId, req.params.id)
    if (!old) return res.status(404).json({ error: '记忆不存在或无权修改' })
    const content = String(req.body?.content ?? old.content).trim()
    if (!content || content.length > 200) {
      return res.status(400).json({ error: 'content 必须为 1–200 字' })
    }
    // 修改是写入的绕行通道：同样必须过合规校验，否则「先存正常规则再改成歧视规则」就能绕过
    const compliance = screenMemoryText(content)
    if (compliance.level === 'reject') {
      recordAudit({
        userId: actorUserId, actor: req.user.username, action: 'account.memory_update_rejected',
        target: String(req.params.id), ip: req.ip,
        detail: { category: compliance.category, matched: compliance.matched, memoryUserId }
      })
      return res.status(422).json({ error: compliance.message, compliance })
    }
    deleteMemory(memoryUserId, req.params.id)
    deleteMemoryVector(memoryUserId, Number(req.params.id)).catch(() => {})
    const importance = Number.isFinite(req.body?.importance)
      ? Math.max(0, Math.min(100, req.body.importance)) : old.importance
    const category = ['identity', 'constraint', 'fact', 'preference', 'skill', 'project'].includes(req.body?.category)
      ? req.body.category : old.category
    const added = addMemory(memoryUserId, content, { importance, category, confidence: old.confidence })
    if (!added.saved && !added.id) return res.status(500).json({ error: '修改失败' })
    recordAudit({
      userId: actorUserId, actor: req.user.username,
      action: compliance.level === 'risk' ? 'account.memory_update_risk' : 'account.memory_update',
      target: String(req.params.id), ip: req.ip,
      detail: {
        ...(compliance.level === 'risk'
          ? { riskCategory: compliance.category, matched: compliance.matched }
          : {}),
        memoryUserId
      }
    })
    res.json({ ok: true, id: added.id, content: added.content, importance, category, compliance })
  } catch (err) {
    console.error('修改记忆失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3d) 长期记忆：历史链（被取代的旧记忆，用于「这条规则以前是什么」）
// ---------------------------------------------------------------------------
accountRouter.get('/memory/history', (req, res) => {
  try {
    const all = listMemories(resolveMemoryUser(req), { includeSuperseded: true })
    const superseded = all.filter(m => m.supersededBy)
    res.json({ ok: true, data: superseded, total: superseded.length })
  } catch (err) {
    console.error('读取记忆历史失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3e) 长期记忆：导出（客户换部署/换模型时把记忆带走）
// ---------------------------------------------------------------------------
// 安全铁律：默认只导出 req.user.userId 自己的数据；admin 可通过 ?memoryUserId=
// 导出指定终端用户的记忆（换部署/换模型迁移场景），目标必须真实存在，非法值回落本人。
accountRouter.get('/memory/export', (req, res) => {
  try {
    const data = listMemories(resolveMemoryUser(req), { includeSuperseded: true })
    res.setHeader('Content-Disposition', 'attachment; filename="ai-server-memory.json"')
    res.json({ ok: true, version: 1, exportedAt: Date.now(), count: data.length, data })
  } catch (err) {
    console.error('导出记忆失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3f) 长期记忆：重建向量索引
// ---------------------------------------------------------------------------
// 为什么需要这个接口：记忆的向量索引是"可重建的缓存"，
// SQLite 才是事实来源。功能上线前写入的存量记忆没有向量，
// 它们的检索召回率会明显低于新记忆（只能靠降级路径按重要性选取）。
// 这个接口把该用户的存量记忆补建进索引，一次调用解决。
accountRouter.post('/memory/reindex', async (req, res) => {
  try {
    const userId = resolveMemoryUser(req)
    const memories = listActiveMemories(userId).map(m => ({
      id: m.id, content: m.content, userId, category: m.category, importance: m.importance
    }))
    const result = await reconcileIndex(userId, memories)
    console.log('[account] 记忆向量重建：%s 补建 %d / 重建 %d / 清理 %d',
      userId, result.indexed, result.rebuilt, result.removed)
    res.json({ ok: true, ...result, total: memories.length })
  } catch (err) {
    console.error('重建记忆向量索引失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 3g) 长期记忆：一键清空（合规删除闭环 —— 个保法/PIPL 的删除权要能一次行权）
// ---------------------------------------------------------------------------
// 注意注册顺序：必须挂在 DELETE /memory/:id 之前，否则 'all' 会被当成 :id 处理。
// 为什么加 confirm 闸门：这是批量不可逆操作，一次误调用就清空整个记忆池；
// 要求显式携带 confirm=yes（或 body {confirm:true}）才能执行。
accountRouter.delete('/memory/all', async (req, res) => {
  try {
    const memoryUserId = resolveMemoryUser(req)
    const confirmed = req.query?.confirm === 'yes' || req.body?.confirm === true
    if (!confirmed) {
      return res.status(400).json({
        error: '清空全部记忆是不可逆操作，必须显式确认：DELETE /api/memory/all?confirm=yes（或 body {confirm:true}）'
      })
    }
    // 先取全部记忆 id（含被取代的历史），清空后把向量索引一并清掉，
    // 否则检索还会召回已删除的条目，模型判定时会拿到"查无实据"的候选。
    const all = listMemories(memoryUserId, { includeSuperseded: true })
    const deleted = deleteByUser(memoryUserId)
    if (all.length) {
      deleteMemoryVectors(memoryUserId, all.map(m => m.id)).catch(err => {
        console.warn('[account] 清空记忆向量失败：', err.message)
      })
    }
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'account.memory_clear',
      target: String(memoryUserId), ip: req.ip,
      detail: { deleted, memoryUserId } // 归属与调用方不同时（admin 代终端用户清空）可追溯
    })
    res.json({ ok: true, deleted, memoryUserId })
  } catch (err) {
    console.error('清空记忆失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 4) 长期记忆：删除单条
// ---------------------------------------------------------------------------
accountRouter.delete('/memory/:id', (req, res) => {
  try {
    const memoryUserId = resolveMemoryUser(req)
    // deleteMemory(memoryUserId, id) 内部把 user_id 一起写进 WHERE，别人的 id 传进来也删不动。
    // :id 来自 URL（不可信），作为参数传给参数化 SQL，绝不拼字符串。
    const ok = deleteMemory(memoryUserId, req.params.id)
    // 404 同时覆盖「不存在」与「不属于你」：不区分，避免泄露记忆 id 的存在性
    if (!ok) return res.status(404).json({ error: '记忆不存在或无权删除' })
    // 同步清向量索引：否则检索还会召回已删除的记忆，
    // 而它的正文已经不在库里，模型判定时会拿到一条查无实据的候选。
    deleteMemoryVector(memoryUserId, Number(req.params.id)).catch(err => {
      console.warn('[account] 清理记忆向量失败：', err.message)
    })
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'account.memory_delete',
      target: req.params.id, ip: req.ip,
      detail: { memoryUserId } // admin 代终端用户删除时，审计可追溯到归属
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('删除记忆失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 5) 会话：删除（按 userId 校验归属）
// ---------------------------------------------------------------------------
accountRouter.delete('/threads/:threadId', (req, res) => {
  try {
    // deleteThread 把归属校验写进 DELETE 的 WHERE（id = ? AND user_id = ?）并返回删除条数，
    // thread_runs 借外键 ON DELETE CASCADE 连带清理，不会留孤儿快照
    const removed = deleteThread(req.params.threadId, req.user.userId)
    // 0 条 = 不存在或不属于该用户，统一给 404，不泄露会话是否存在
    if (!removed) return res.status(404).json({ error: '会话不存在或无权删除' })
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'account.thread_delete',
      target: req.params.threadId, ip: req.ip
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('删除会话失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 6) 管理员：停用 / 启用某个账号
// ---------------------------------------------------------------------------
accountRouter.patch('/admin/users/:id/status', (req, res) => {
  // admin 校验写在 Router 内部（index.js 的 requireAdmin 未导出，不能依赖它）。
  //   ① role === 'admin'；② authType === 'session' —— 管理动作必须可追溯到
  //      「浏览器里那个人」，与 index.js 现有 /api/admin/* 接口完全同一口径，
  //      API Key 即使是 admin 签发的也不给管理权限（封住 key 泄露的爆炸半径）。
  // 用可选链兜底：万一漏挂全局鉴权，也会因 role 不是 admin 落到 403，不会放行。
  if (req.user?.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' })
  if (req.user?.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })

  try {
    const { disabled } = req.body || {}
    if (typeof disabled !== 'boolean') {
      return res.status(400).json({ error: 'disabled 必须是布尔值' })
    }
    const targetId = req.params.id
    // 禁止操作自己：把自己停用会立刻把自己锁在系统外（后续连解封都得换号），
    // 这类「自锁」没有正当场景，直接挡掉；启用自己也一并禁止，语义更干净
    if (targetId === req.user.userId) {
      return res.status(400).json({ error: '不能停用或启用自己' })
    }
    // 只更新 disabled 一列，参数化；:id 不拼进 SQL。列是 INTEGER，布尔落成 1 / 0
    const info = db.prepare('UPDATE users SET disabled = ? WHERE id = ?')
      .run(disabled ? 1 : 0, targetId)
    if (!info.changes) return res.status(404).json({ error: '用户不存在' })

    recordAudit({
      userId: req.user.userId, actor: req.user.username,
      action: disabled ? 'admin.user_disable' : 'admin.user_enable',
      target: targetId, detail: { disabled }, ip: req.ip
    })
    res.json({ ok: true })
  } catch (err) {
    console.error('设置用户停用状态失败', err)
    res.status(500).json({ error: err.message })
  }
})

// 7) 管理员：提升 / 降低本租户成员的角色（租户内 RBAC）
// ---------------------------------------------------------------------------
// 租户库是分库的，这里所有 db.prepare 自动落到当前租户库——租户 A 的 admin
// 即使猜到租户 B 的用户 id，也查不到、改不到（B 的数据在另一个库文件里）。
// 三道防自锁：
//   ① 不能改自己（防止管理员把自己降权后租户无人可管）；
//   ② 不能把最后一个 admin 降权（防止租户整体失去管理员）；
//   ③ role 白名单，只允许 user/admin，禁止写入任意字符串。
accountRouter.patch('/admin/users/:id/role', (req, res) => {
  if (req.user?.role !== 'admin') return res.status(403).json({ error: '需要管理员权限' })
  if (req.user?.authType !== 'session') return res.status(403).json({ error: '管理操作请用网页登录后进行' })

  try {
    const { role } = req.body || {}
    if (role !== 'user' && role !== 'admin') {
      return res.status(400).json({ error: 'role 只能是 user 或 admin' })
    }
    const targetId = req.params.id
    if (targetId === req.user.userId) {
      return res.status(400).json({ error: '不能修改自己的角色' })
    }
    const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(targetId)
    if (!target) return res.status(404).json({ error: '用户不存在' })
    if (target.role === 'admin' && role === 'user') {
      const adminCount = db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin'").get().n
      if (adminCount <= 1) {
        return res.status(400).json({ error: '不能降低最后一个管理员的权限' })
      }
    }
    if (target.role === role) return res.json({ ok: true, role })

    db.prepare('UPDATE users SET role = ? WHERE id = ?').run(role, targetId)
    recordAudit({
      userId: req.user.userId, actor: req.user.username,
      action: 'admin.set_role', target: targetId,
      detail: { from: target.role, to: role, tenant: req.tenantId || 'default' }, ip: req.ip
    })
    res.json({ ok: true, role })
  } catch (err) {
    console.error('设置用户角色失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 8) 管理员：代建账号 / 重置他人密码 / 彻底删号（生产运维闭环）
// ---------------------------------------------------------------------------
// 这三个是之前明确记在「账号体系还缺什么」里的硬缺口：没有它们，离职员工的
// 账号只能靠 scripts/db.mjs 手搓 SQL 删，还容易漏掉会话/向量/磁盘文件。
// 校验口径与 6)/7) 完全一致：role=admin + authType=session，API Key 即使是
// admin 签发的也不给管理权限（封住 key 泄露的爆炸半径）。
const userLifecycle = require('./user-lifecycle')

function requireAdminSession(req, res) {
  if (req.user?.role !== 'admin') { res.status(403).json({ error: '需要管理员权限' }); return false }
  if (req.user?.authType !== 'session') { res.status(403).json({ error: '管理操作请用网页登录后进行' }); return false }
  return true
}

accountRouter.post('/admin/users', (req, res) => {
  if (!requireAdminSession(req, res)) return
  try {
    const result = userLifecycle.createUser({
      username: req.body?.username, password: req.body?.password, role: req.body?.role || 'user'
    })
    if (result.error) return res.status(result.status).json({ error: result.error })
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'admin.user_create',
      target: result.id, detail: { username: req.body.username, role: result.role }, ip: req.ip
    })
    res.json(result)
  } catch (err) {
    console.error('创建用户失败', err)
    res.status(500).json({ error: err.message })
  }
})

accountRouter.post('/admin/users/:id/password', (req, res) => {
  if (!requireAdminSession(req, res)) return
  try {
    if (req.params.id === req.user.userId) {
      return res.status(400).json({ error: '请走「修改密码」入口改自己的密码' })
    }
    const result = userLifecycle.resetPassword(req.params.id, req.body?.password)
    if (result.error) return res.status(result.status).json({ error: result.error })
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'admin.user_reset_password',
      target: req.params.id, detail: { revokedSessions: result.revokedSessions }, ip: req.ip
    })
    res.json(result)
  } catch (err) {
    console.error('重置密码失败', err)
    res.status(500).json({ error: err.message })
  }
})

accountRouter.delete('/admin/users/:id', (req, res) => {
  if (!requireAdminSession(req, res)) return
  try {
    const target = db.prepare('SELECT id, username, role FROM users WHERE id = ?').get(req.params.id)
    if (!target) return res.status(404).json({ error: '用户不存在' })
    const allowed = userLifecycle.canDelete(target, req.user.userId)
    if (allowed.error) return res.status(allowed.status).json({ error: allowed.error })
    // 显式确认闸门：删号不可逆且波及多个存储，误点一下代价太高
    if (req.body?.confirm !== true && req.query?.confirm !== 'yes') {
      return res.status(400).json({ error: '删除用户及全部数据不可逆，必须带 confirm: true（或 ?confirm=yes）' })
    }
    const result = userLifecycle.deleteUser(req.params.id)
    if (result.error) return res.status(result.status).json({ error: result.error })
    recordAudit({
      userId: req.user.userId, actor: req.user.username, action: 'admin.user_delete',
      target: req.params.id, detail: { username: result.username, removed: result.removed, counts: result.counts }, ip: req.ip
    })
    res.json(result)
  } catch (err) {
    console.error('删除用户失败', err)
    res.status(500).json({ error: err.message })
  }
})

// ---------------------------------------------------------------------------
// 9) 管理员：运行指标快照（ops-metrics + ops-alert）
// ---------------------------------------------------------------------------
accountRouter.get('/admin/ops/metrics', (req, res) => {
  if (!requireAdminSession(req, res)) return
  try {
    const metrics = require('./ops-metrics').getSnapshot()
    const alerts = require('./ops-alert').getErrorStats()
    res.json({ ok: true, metrics, alerts })
  } catch (err) {
    console.error('读取运行指标失败', err)
    res.status(500).json({ error: err.message })
  }
})

module.exports = { accountRouter }
