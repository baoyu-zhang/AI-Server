/**
 * routes/documents.js —— 知识库文档上传/管理 + 会话级临时附件 + 会话历史读出口
 *
 * 从 index.js 抽出（原 1789~2174、2522~2604 行）。把 multer 配置与所有处理上传的
 * 端点放在同一个模块：文件类型白名单、大小上限、失败清理路径必须共用同一套常量，
 * 分成两个文件改一处忘一处是典型事故来源。
 *
 * 场景解耦：docType / 业务字段名全部来自 scenario-registry 与插件，
 * 底座不出现 candidateId / orderId 之类的具体业务字段。
 */
const multer = require('multer')
const fs = require('fs')
const path = require('path')
const { randomUUID } = require('node:crypto')
const {
  UPLOAD_DIR, ALLOWED_EXTS, LEGACY_EXTS, IMAGE_EXTS, extractFileText, splitTextIntoChunks
} = require('../rag-utils')
const {
  getDocuments, getDocumentContext, deleteDocument, deleteDocumentByFileId, batchInsertEmbedding
} = require('../rag-vector')
const {
  addSessionFile, addSessionImage, deleteSessionFile, getSessionFileContext
} = require('../session-files')
const { saveImage } = require('../image-store')
const { loadScenarioPlugin } = require('../scenario-tools')
const {
  getAllDocTypes, getScenario, getBizFieldWhitelist, parseScenarioBiz
} = require('../scenario-registry')
const { recordAudit } = require('../audit')
const { claimSession } = require('../session-ownership')
const { listThreads, getThreadMessages } = require('../threads-store')
const { findPendingInterrupts } = require('../agui-tools')

// 提到模块顶层：routes/error-handler.js 要用它把 multer 的 413 错误翻译成
// 「文件超过 20MB」这种人话，放在函数里就只有模块内部看得见。
const MAX_FILE_SIZE = 20 * 1024 * 1024 // 单文件大小上限 20MB（旧注释写 10MB 与代码不符，已更正）

function registerDocumentRoutes(app) {
  // ========== 文件上传配置 ==========
  const MAX_BATCH_FILES = 20 // 单次批量上传的文件数上限，防止一次请求把内存和事件循环打满

  // multer 以 latin1 解析文件名，中文会乱码，这里转回 utf8
  function fixFileName(name = '') {
    if (!/[\u0080-\u00ff]/.test(name)) return name
    const decoded = Buffer.from(name, 'latin1').toString('utf8')
    return decoded.includes('\uFFFD') ? name : decoded
  }

  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, UPLOAD_DIR),
    // 保留原始文件名，但去掉可能携带的路径分隔符
    filename: (req, file, cb) =>
      cb(null, Date.now() + '-' + fixFileName(file.originalname).replace(/[\\/]/g, '_'))
  })

  // 知识库文档的格式校验（单文件 / 批量共用），.doc 单独提示「另存为」
  function docFileFilter(req, file, cb) {
    const ext = path.extname(file.originalname).toLowerCase()
    if (!ALLOWED_EXTS.includes(ext)) {
      // .doc 单独提示「另存为」：用户以为「Word 不能传」，实际只是老格式不认
      const hint = LEGACY_EXTS.includes(ext) ? '；.doc 是 2003 之前的老格式，请用 Word 另存为 .docx 后重试' : ''
      return cb(new Error(`不支持的文件类型：${ext || '未知'}，仅支持 ${ALLOWED_EXTS.join(' / ')}${hint}`))
    }
    cb(null, true)
  }

  const upload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE }, // 超过上限时 multer 中止写入并抛 LIMIT_FILE_SIZE
    fileFilter: docFileFilter
  })

  // 批量上传：同一请求收多个文件，单文件仍受 20MB 限制，总数受 MAX_BATCH_FILES 限制。
  // 注意 multer 的 fileFilter 对 array 是"整批拒绝"——任何一个文件格式不对，整个请求 400，
  // 所以前端要先把格式校验做在前面；后端这里的部分成功语义针对的是解析/入库阶段。
  const batchUpload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE, files: MAX_BATCH_FILES },
    fileFilter: docFileFilter
  })

  // 会话附件额外允许图片：图片不解析文本，直接交给视觉模型
  const SESSION_ALLOWED_EXTS = [...ALLOWED_EXTS, ...IMAGE_EXTS]
  const sessionUpload = multer({
    storage,
    limits: { fileSize: MAX_FILE_SIZE },
    fileFilter: (req, file, cb) => {
      const ext = path.extname(fixFileName(file.originalname)).toLowerCase()
      if (!SESSION_ALLOWED_EXTS.includes(ext)) {
        return cb(new Error(`不支持的文件类型：${ext || '未知'}，仅支持 ${SESSION_ALLOWED_EXTS.join(' / ')}`))
      }
      cb(null, true)
    }
  })

  // 图片后缀 -> MIME，供视觉模型识别
  const IMAGE_MIME = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif'
  }

  // multer 的错误不会进入路由的 try/catch，这里统一转成 JSON 响应
  const uploadSessionFile = (req, res, next) => {
    sessionUpload.single('file')(req, res, (err) => {
      if (!err) return next()
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `文件超过大小限制（${MAX_FILE_SIZE / 1024 / 1024}MB）` })
      }
      return res.status(400).json({ error: err.message })
    })
  }

  // ========== 上传接口 ==========
  // 解析 → 切块 → 覆盖同名旧片段 → 入库，全部在服务端一次完成。
  // 为什么不再有 /api/embedding-add：那个端点接收前端传来的 chunks 直接入库，等于绕过了文件解析，
  // 任何人都能往知识库写任意文本（语料投毒，且能覆盖同名文档）；切块结果还要在网络上白跑两趟。
  // 业务标签白名单：只认这几类，前端传别的值一律丢弃，避免脏值进 metadata 后过滤失效。
  // 取所有场景的并集（而不是当前场景的）：老调用方传的 'resume' 在切到别的场景后仍要能传，
  // 否则历史数据管理界面会坏掉。当前场景自己的校验规则见 scenario-registry.js。
  const DOC_TYPES = getAllDocTypes()

  /**
   * 安静地删掉落盘文件。
   *
   * 两个细节都是踩出来的：
   *   ① 必须同步：异步 unlink 会把「文件还在」的窗口留给紧接着的逻辑；
   *   ② 必须吞掉异常：清理本来就是失败路径上的补偿动作，删不掉只该记日志，
   *      不能因为"删不掉"把原本准确的 400（文件格式不对）变成 500（服务端故障）。
   */
  function removeFileQuietly(filePath) {
    if (!filePath) return
    try {
      fs.rmSync(filePath, { force: true })
    } catch (err) {
      console.warn(`清理上传文件失败（不影响本次响应）：${filePath}`, err.message)
    }
  }

  /**
   * 决定本次入库最终使用的文件名。
   * 同名文档有两种完全不同的含义，必须分开处理：
   *   ① 同一个业务对象重新上传（docType + 业务标签完全一致）→ 沿用原名，覆盖旧片段，幂等；
   *   ② 不同业务对象的同名文件（两个候选人都叫「简历.md」）→ 加序号另存。
   *      不加序号的话，后面那句 deleteDocument(fileName) 会把前一个人的简历删掉——
   *      这是"上传即覆盖"最危险的副作用，而且在单候选人测试时永远发现不了。
   * 判断依据只能是业务标签，不能靠文件名：文件名是给人看的，业务标签才是身份。
   *
   * 业务标签有哪些、叫什么，由当前场景决定（见 scenario-registry 的 bizFields）。
   * 写死 jobId/candidateId 就等于把招聘焊进底座——换场景时幂等判断会失效，
   * 后果是「同一张订单传两次被当成两个对象」，覆盖机制直接失灵。
   *
   * @param {string} fileName 原始文件名
   * @param {{docType?: string, userId?: string}} biz
   * @returns {Promise<string>}
   */
  async function resolveDocName(fileName, biz) {
    // 只在"自己可见"的文档里找同名：别的用户的同名文件对当前用户必须像不存在一样，
    // 否则 B 传「简历.md」会被 A 的同名文件顶成 -2，自己看着莫名其妙的文件名
    const docs = await getDocuments(biz.userId)
    const sameName = docs.filter(doc => doc.fileName === fileName)
    // 当前场景声明的业务字段：招聘是 jobId/candidateId，合同是 contractId/clauseId，
    // 订单是 orderId/policyId。用声明来比对，底座不需要知道具体是哪个行业的字段。
    const scenario = getScenario()
    const bizFields = scenario.bizFields || []
    // 同一业务对象 = 业务标签 + 归属都一致；无主旧文档（userId undefined）与带主的新上传不算同主
    const sameOwner = sameName.some(doc =>
      doc.docType === biz.docType &&
      bizFields.every(field => doc[field] === biz[field]) &&
      doc.userId === biz.userId
    )
    if (!sameName.length || sameOwner) return fileName

    const ext = path.extname(fileName)
    const base = fileName.slice(0, fileName.length - ext.length)
    let seq = 2
    // 必须循环到没被占用为止：只加一次 -2 的话，第三次上传又撞上 -2，覆盖问题原样复现
    while (docs.some(doc => doc.fileName === `${base}-${seq}${ext}`)) seq++
    return `${base}-${seq}${ext}`
  }

  /**
   * 单份文档的解析 + 切块 + 入库全流程，单文件接口与批量接口共用。
   * 调用方负责：① 传已落盘的 filePath；② 业务标签的合法性校验；③ 失败时清理 filePath。
   * 返回结构化结果，抛出的错误都是「文件本身不合适」的客户端问题（调用方按 400 处理）。
   *
   * 抽出来的原因：批量上传要和单文件走完全一致的解析/脱敏/切块/同名/删旧插新逻辑，
   * 复制一份代码迟早会在某次改动里漏掉一处，导致两种上传方式结果不一致。
   */
  async function ingestOneDocument({ filePath, uploadName, docType, userId, ...bizTags }) {
    const ext = path.extname(uploadName).toLowerCase()
    const rawText = await extractFileText(filePath, ext)
    const chunks = splitTextIntoChunks(rawText, 800, 150)
    if (!chunks.length) throw new Error('未能从文件中解析出文本')

    // P2：同一文件所有 chunk 共用一个稳定 id，删除时按它精确匹配，不再依赖「文件名全局唯一」
    const biz = { docType, userId, fileId: randomUUID() }
    // 业务 id 字段（jobId/candidateId 或 contractId/clauseId…）按当前场景从入参取，
    // 不写死字段名——写死就意味着换场景要改底座。
    // bizFields 来自场景注册表，bizTags 是本次上传解析出来的全部业务标签。
    for (const field of getBizFieldWhitelist()) {
      if (field === 'userId') continue
      const value = bizTags[field]
      if (value !== undefined && value !== null && value !== '') biz[field] = value
    }
    // 同名不同候选人时改名，避免 deleteDocument 把别人的简历删掉
    const fileName = await resolveDocName(uploadName, biz)
    const renamed = fileName !== uploadName

    // 先删自己可见的旧片段，再插新的：覆盖上传幂等，且删不动别人的同名文件
    const removed = await deleteDocument(fileName, userId)
    await batchInsertEmbedding(chunks, fileName, biz)

    // 场景钩子：某些文档类型入库后要做业务登记（如招聘场景的「简历入库即登记候选人」）。
    // 为什么交给插件：底座不该知道"简历"这个概念——换个场景，入库后登记什么完全不同。
    const plugin = loadScenarioPlugin()
    if (plugin && typeof plugin.onDocumentIngested === 'function') {
      try {
        await plugin.onDocumentIngested({ docType, fileName, biz, userId })
      } catch (err) {
        console.error(`[scenario] 插件 ${plugin.id} 入库钩子失败：`, err.message)
      }
    }

    return {
      filename: fileName,
      renamed,
      chunkCount: chunks.length,
      removed,
      docType,
      // 业务标签原样回传：前端要靠它把"这份文件属于谁"显示出来。
      // 不写死 jobId/candidateId——返回当前场景实际写入的那些字段。
      ...biz,
      msg: `成功入库${chunks.length}个文本块${removed ? `，已覆盖旧片段${removed}个` : ''}${renamed ? `，同名文件已另存为「${fileName}」` : ''}`
    }
  }

  // 从 FormData 普通字段解析并校验业务标签；不合法直接抛错（含中文提示，前端可直接显示）
  function parseDocBiz(body) {
    // 校验规则来自场景注册表（当前场景允许哪些 docType、哪类文档必须带哪个业务 id）。
    // 换场景不用改这里——招聘场景要求「简历带 candidateId、JD 带 jobId」，
    // 合同场景要求「合同带 contractId」，规则都在 scenario-registry.js 的场景定义里。
    return parseScenarioBiz(body)
  }

  app.post('/api/upload-doc', upload.single('file'), async (req, res) => {
    // 提到 try 外面：校验失败时也要能拿到路径去删文件
    const filePath = req.file?.path
    try {
      if (!req.file) return res.status(400).json({ error: '请上传文件' })

      // multer 会把 FormData 里除文件外的普通字段放进 req.body
      const biz = parseDocBiz(req.body)
      const saved = await ingestOneDocument({
        filePath,
        uploadName: fixFileName(req.file.originalname),
        ...biz,
        userId: req.user.userId
      })

      res.json({ ok: true, ...saved })
      // 入库是写操作，审计要能回答"这份简历是谁什么时候传的"（覆盖上传也算一次）
      recordAudit({
        userId: req.user.userId,
        actor: req.user.username,
        ip: req.ip,
        action: 'doc.upload',
        target: saved.filename,
        detail: { ...biz, chunks: saved.chunkCount, removed: saved.removed, renamed: saved.renamed }
      })
    } catch (err) {
      console.error('文档上传解析失败：', err)
      // 解析阶段抛错（加密文档 / 损坏 docx / 扫描版 PDF）也要清掉已落盘的文件，
      // 否则用户每重试一次，uploads 里就多一份谁都认不出来的孤儿文件。
      removeFileQuietly(filePath)
      // 这类失败都是「文件本身不合适」，属于客户端问题：400 而不是 500
      res.status(400).json({ error: err.message })
    }
  })

  /**
   * 批量上传：一次请求收多个文件（最多 MAX_BATCH_FILES 个），逐份独立处理。
   *
   * 设计要点（部分成功语义）：
   *   ① 单个文件解析/入库失败只记进该文件的 results 项，不影响其他文件——传 10 篇里有 1 篇
   *      是加密 docx，其余 9 篇仍要正常入库，不能整批回滚。
   *   ② 失败文件的落盘原件立刻清掉，不留孤儿；成功的保留（与单文件接口一致）。
   *   ③ multer 的 fileFilter 是"整批拒绝"——任何一个文件格式不对，整个请求在中间件层 400，
   *      那些已经落盘的文件不会进路由 try/catch，所以这里用包装中间件兜底清理 req.files。
   *   ④ 解析/embedding 是重活，串行 await 而非 Promise.all：一次批量可能十几篇、每篇几十块，
   *      并发会把 embedding worker 池和向量库的串行写队列同时打满，反而更慢还可能踩 SQLite 锁。
   */
  const uploadDocsFiles = (req, res, next) => {
    batchUpload.array('files', MAX_BATCH_FILES)(req, res, (err) => {
      if (!err) return next()
      // 整批被拒时 req.files 里可能已有部分落盘文件，必须清掉
      for (const f of req.files || []) removeFileQuietly(f.path)
      if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `有文件超过大小限制（${MAX_FILE_SIZE / 1024 / 1024}MB）` })
      }
      if (err instanceof multer.MulterError && err.code === 'LIMIT_UNEXPECTED_FILE') {
        return res.status(400).json({ error: `单次最多上传 ${MAX_BATCH_FILES} 个文件` })
      }
      return res.status(400).json({ error: err.message })
    })
  }

  app.post('/api/upload-docs', uploadDocsFiles, async (req, res) => {
    const files = req.files || []
    if (!files.length) return res.status(400).json({ error: '请上传文件' })

    let biz
    try {
      biz = parseDocBiz(req.body) // 业务标签对所有文件一致，校验一次即可
    } catch (err) {
      for (const f of files) removeFileQuietly(f.path)
      return res.status(400).json({ error: err.message })
    }

    const results = []
    for (const file of files) {
      const uploadName = fixFileName(file.originalname)
      try {
        const saved = await ingestOneDocument({ filePath: file.path, uploadName, ...biz, userId: req.user.userId })
        results.push({ ok: true, originalName: uploadName, ...saved })
        recordAudit({
          userId: req.user.userId,
          actor: req.user.username,
          ip: req.ip,
          action: 'doc.upload',
          target: saved.filename,
          detail: { ...biz, chunks: saved.chunkCount, removed: saved.removed, renamed: saved.renamed, batch: true }
        })
      } catch (err) {
        console.error(`[batch upload] 「${uploadName}」入库失败：`, err.message)
        removeFileQuietly(file.path)
        results.push({ ok: false, originalName: uploadName, error: err.message })
      }
    }

    const succeeded = results.filter(r => r.ok).length
    res.json({
      ok: true,
      total: results.length,
      succeeded,
      failed: results.length - succeeded,
      results
    })
  })

  // 文档列表：按文件名聚合，前端左侧文档栏使用。只列当前用户可见的
  app.get('/api/documents', async (req, res) => {
    try {
      const data = await getDocuments(req.user.userId)
      res.json({ ok: true, data })
    } catch (err) {
      console.error('获取文档列表失败', err)
      res.status(500).json({ error: err.message })
    }
  })
  // 删除文档：按文件名删掉向量库中对应的全部片段。只删得动自己可见的，
  // 删到 0 说明文件不存在或不属于你——不能把"别人有这个文件"泄露成删除成功
  app.post('/api/documents/delete', async (req, res) => {
    try {
      // P2：前端从 /api/documents 拿到 fileId 后原样回传；老前端/老文档仍按 fileName 删
      const { fileName, fileId } = req.body || {}
      const key = fileId || fileName
      if (!key) return res.status(400).json({ error: '缺少 fileId 或 fileName' })
      const removed = fileId
        ? await deleteDocumentByFileId(fileId, req.user.userId)
        : await deleteDocument(fileName, req.user.userId)
      // 删除失败（别人的文件 / 不存在）同样记一条：越权尝试是最该留痕的动作
      recordAudit({
        userId: req.user.userId,
        actor: req.user.username,
        ip: req.ip,
        action: 'doc.delete',
        target: String(key),
        detail: { ok: removed > 0, removedChunks: removed, by: fileId ? 'fileId' : 'fileName' }
      })
      if (!removed) return res.status(404).json({ error: '文档不存在或无权删除' })
      res.json({ ok: true, ...(fileId ? { fileId } : { fileName }), removed })
    } catch (err) {
      console.error('删除文档失败', err)
      res.status(500).json({ error: err.message })
    }
  })
  // 引用定位：取被引片段在原文中的前后邻域，供前端弹窗展示上下文
  // 两个来源分开查：知识库走向量库（可见性过滤），附件走内存会话（归属校验）
  app.post('/api/documents/context', async (req, res) => {
    try {
      const { fileName, chunkIndex, fileId, sessionId } = req.body || {}
      const windowSize = 1 // 前后各 1 段够核实语义；再大会让弹窗长得像全文
      if (fileId) {
        // 附件路径：必须校验会话归属，B 用户不能借 sessionId 读 A 的附件内容
        if (!sessionId || !claimSession(sessionId, req.user.userId)) {
          return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
        }
        const chunks = getSessionFileContext(sessionId, fileId, chunkIndex, windowSize)
        if (!chunks) return res.status(404).json({ error: '附件不存在或片段已失效' })
        return res.json({ ok: true, fileName, chunks })
      }
      if (!fileName || !Number.isInteger(chunkIndex)) {
        return res.status(400).json({ error: '缺少 fileName 或 chunkIndex' })
      }
      const chunks = await getDocumentContext(fileName, chunkIndex, windowSize, req.user.userId)
      // 空数组 = 序号在库里不存在（文档重传后片段数变了），明确告诉前端"无法定位"
      res.json({ ok: true, fileName, chunks })
    } catch (err) {
      console.error('引用定位失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ========== 会话级临时附件：只服务本次对话，不写入知识库 ==========
  // 文档：解析文本并生成向量；图片：保存 base64，随消息交给视觉模型
  app.post('/api/session-files/upload', uploadSessionFile, async (req, res) => {
    try {
      const { sessionId } = req.body
      if (!sessionId) return res.status(400).json({ error: '缺少 sessionId' })
      if (!req.file) return res.status(400).json({ error: '请上传文件' })
      // 会话归属绑定：第一次上传的人拥有这个会话，其他人（包括改了前端代码的）传不进去
      if (!claimSession(sessionId, req.user.userId)) {
        return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
      }

      const fileName = fixFileName(req.file.originalname)
      const ext = path.extname(fileName).toLowerCase()

      // 图片不解析文本、不向量化：读成 base64 存入会话，聊天时拼到 user 消息里
      if (IMAGE_EXTS.includes(ext)) {
        const buffer = await fs.promises.readFile(req.file.path)
        const mime = IMAGE_MIME[ext] || 'image/png'
        // 先生成 id：磁盘、内存会话、前端 URL 三处必须用同一个 id，否则刷新后对不上
        const fileId = `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
        const saved = saveImage({ fileId, userId: req.user.userId, fileName, mime, buffer })
        const file = addSessionImage(sessionId, {
          fileId,
          fileName,
          mimeType: mime,
          buffer,
          size: req.file.size,
          url: saved.url
        })
        return res.json({ ok: true, file: { ...file, kind: 'image', url: saved.url } })
      }

      const rawText = await extractFileText(req.file.path, ext)
      // 第三个参数传 req.user.userId（而不是 body 里的任何字段）：附件归属要跟鉴权结果走，
      // 落盘后合规「删除用户全部数据」才能按人清干净。session-files-store 会把它写进
      // session_files.user_id，重启后按 sessionId 回填时不影响任何对外返回结构。
      const file = await addSessionFile(sessionId, {
        fileName,
        text: rawText,
        size: req.file.size
      }, req.user.userId)
      res.json({ ok: true, file: { ...file, kind: 'doc' } })
    } catch (err) {
      console.error('会话附件处理失败：', err)
      res.status(500).json({ error: err.message })
    } finally {
      // 删除 multer 的临时上传原件：解析出的文本块与向量已由 session-files-store 落到
      // uploads/session-files/<fileId>.json，图片本体已由 image-store 落到 data/images，
      // 这份临时文件不再有用（改造前它是唯一副本，删掉就等于把内存之外的数据全清了）。
      if (req.file?.path) fs.promises.unlink(req.file.path).catch(() => { })
    }
  })
  // 删除会话中的一个附件
  app.post('/api/session-files/delete', (req, res) => {
    try {
      const { sessionId, fileId } = req.body || {}
      if (!sessionId || !fileId) return res.status(400).json({ error: '缺少 sessionId 或 fileId' })
      if (!claimSession(sessionId, req.user.userId)) {
        return res.status(403).json({ error: '会话归属其他用户，拒绝访问' })
      }
      const removed = deleteSessionFile(sessionId, fileId)
      res.json({ ok: true, removed })
    } catch (err) {
      console.error('删除会话附件失败', err)
      res.status(500).json({ error: err.message })
    }
  })

  // ========== 会话历史（落库的读出口） ==========
  // 写入在 /agui 的 finally 里自动完成，这两个端点只读：
  //   列表 → 会话恢复页/历史侧栏；消息快照 → 选中某个会话后还原整段对话。
  // 历史的运行时口径不变：对话仍以客户端带来的 messages 为准，这里只是兜底副本。
  app.get('/api/threads', (req, res) => {
    res.json({ ok: true, data: listThreads(req.user.userId) })
  })
  app.get('/api/threads/:threadId/messages', (req, res) => {
    const result = getThreadMessages(req.params.threadId, req.user.userId)
    // 404 同时覆盖"不存在"和"存在但不属于你"：不区分才能不泄露会话 id 的存在性
    if (!result) return res.status(404).json({ error: '会话不存在或无权访问' })
    // 未闭环的审批中断一并返回：前端据此重建确认卡片（见 findPendingInterrupts）
    res.json({ ok: true, ...result, pendingInterrupts: findPendingInterrupts(result.messages) })
  })

}

module.exports = { registerDocumentRoutes, MAX_FILE_SIZE }
