# AI-Server 项目文件说明

> 这份文档回答三个问题：哪些文件真正跑在线上链路里、每个文件解决什么问题、背后对应哪些知识点。
>
> 判断标准：**"是否进入前端实际调用的请求链路"**。只被脚本引用、或没有任何调用方的文件，单独归类。
> 行数以当前代码为准（`wc -l` 实测，2026-11-13）。
>
> 配套阅读：`PRODUCT-GUIDE.md` 第 2 章（技术选型与替代方案对比）、第 3 章（全部端点与接入示例）、`docs/操作手册.md`（运维视角）。

---

## 一、总览（按层分组，共 40 个模块、约 10400 行生产代码）

> 阅读策略：**先纵向（跟着一次请求走），再横向（按层读）**。下面四层从上到下，正好是请求穿过服务的顺序。

### 第 1 层：入口与横切（每个请求都过这里）

| 文件 | 行数 | 一句话职责 |
|---|---|---|
| `index.js` | 2580 | 唯一入口：Express 挂载顺序、全部路由、AG-UI 协议适配、工具定义 |
| `security.js` | 136 | 生产配置硬校验、CORS、安全响应头、请求体限制（最先挂） |
| `auth.js` | 310 | session + API Key 双凭证、登录/注册/登出、登录失败限流、**身份发布到异步上下文**；租户首注册用户原子提升为 admin（first-user-wins）；租户注册邀请码闸门 + 猜码限流 |
| `runtime.js` | 175 | 请求上下文（AsyncLocalStorage）、就绪状态、优雅退出 |
| `embedding-pool.js` | 245 | embedding worker 线程池：生命周期、任务分发、崩溃恢复、**空闲自毁** |
| `embedding-worker.js` | 175 | worker 线程本体：跑本地 embedding 推理，不占主线程 |
| `rate-limit.js` | 63 | 内存滑动窗口限流（按 IP） |
| `quota.js` | 130 | 每日 Token 配额：用户级（DB 计数）+ 租户级套餐层（SUM 租户库当日用量，限额存租户注册表） |
| `prompt-guard.js` | 99 | 提示注入防护：拦截试图改写 system 指令的输入 |
| `runtime.js` | 128 | `/api/health` 探针、`markReady()`、优雅退出（`attachGraceful`） |
| `ops-alert.js` | 207 | 运行时告警（配额超限、模型持续失败等推给管理员） |
| `branding.js` | 176 | 品牌配置（卷内 branding.json，公开 `/api/branding`） |
| `license.js` | 239 | 轻量许可校验（HMAC 签名、到期/坐席，默认只提示不阻断） |

### 第 2 层：聊天主链（业务核心，跟着一次提问走）

| 文件 | 行数 | 一句话职责 |
|---|---|---|
| `chat-core.js` | 411 | 聊天主链路：裁剪/附件/选模型/发起流（协议细节零依赖） |
| `models.js` | 148 | 模型注册表与降级链（快速/思考/视觉三档） |
| `model-fallback.js` | 91 | 单供应商多模型降级（主模型挂了自动切） |
| `model-provider.js` | 新 | 模型接入点唯一出口：`DEEPSEEK_BASE_URL` 切客户内网网关（vLLM/one-api），三处建 provider 全走这里 |
| `mcp-client.js` | 412 | MCP 工具客户端：stdio/http/sse 三种传输、审批标记 |
| `mcp-demo-server.js` | 65 | 测试用玩具 MCP server（已从交付配置摘除，仅验收用） |

### 第 3 层：检索与业务工具（Agent 的"手"）

| 文件 | 行数 | 一句话职责 |
|---|---|---|
| `rag-vector.js` | 621 | 向量 + BM25 双路检索与 RRF 融合、文档入库 |
| `rag-utils.js` | 324 | 文档解析、清洗、三级分块 |
| `session-files.js` | 301 | 会话附件入口（磁盘为准 + 内存缓存） |
| `session-files-store.js` | 210 | 附件持久化（session_files 表 + uploads/session-files/） |
| `score-resume.js` | 450 | 简历×JD 评分（维度+门槛+证据链，独立于协议层可直调） |
| `weather.js` | 156 | 天气查询（专用 Agent 禁用 keep-alive 根治坏连接复用 + 两次 3.5 秒重试 + 并发去重 + 5 分钟缓存 + 阶段播报 onStage，失败抛中文指引；`npm run test:weather`） |
| `candidates-store.js` | 254 | 候选人池（cand 字段级增删改查） |
| `memory-vector.js` | 219 | 记忆向量索引（独立 vectra 目录，与知识库索引物理隔离；写入/删除/检索/对账） |
| `memory-judge.js` | 251 | LLM 记忆判定：一次调用产出 ADD/UPDATE/NOOP + 规范化内容 + 重要性 + 分类 |
| `memory-context.js` | 204 | 记忆注入策略：核心记忆全量 + 一般记忆按需检索 + 盖章（异步，故独立于 chat-core） |

### 第 4 层：数据与状态（落在哪里）

| 文件 | 行数 | 一句话职责 |
|---|---|---|
| `db.js` | 395 | node:sqlite + WAL + 外键 + `PRAGMA user_version` v6 版本化迁移；**多租户路由代理**：按 ALS 里的 tenantId 把 `prepare/exec` 转发到对应租户库，默认租户走原 `app.db` |
| `tenant.js` | 新 | 租户注册表（`data/tenants.json` 原子写）+ 上下文读写 + `runWithTenant()`；邀请码 scrypt 哈希存储/校验/轮换，对外只暴露 `hasInvite` |
| `tenant-resolve.js` | 新 | 阶段 2 HTTP 租户解析：`X-Tenant-Id` 头 / Host 子域名 → ALS 上下文；无标识走默认库；排除 IPv4/IPv6 字面量（否则 127.0.0.1 会误判成租户 127）；`TENANT_BASE_DOMAIN` 生产域名白名单 + `describeTenantMode()` |
| `tenant-admin-routes.js` | 新 | 租户管理接口（注册/列表/停用/邀请码轮换/限额），仅默认库 session admin 可调用 |
| `threads-store.js` | 224 | 会话线程与运行快照（threads / thread_runs） |
| `image-store.js` | 154 | 聊天图片落库 + HMAC 签名 URL（chat_images 表） |
| `usage-store.js` | 59 | 模型用量记账（model_usage 表） |
| `memory-store.js` | 410 | 用户长期记忆的 SQLite 事实来源：CRUD、软取代、衰减、加权淘汰、分类分层 |
| `audit.js` | 75 | 操作审计（audit_log 表，只追加） |
| `account-routes.js` | 214 | 账号自助/记忆/会话删除/用户停用/租户内角色管理（`PATCH /api/admin/users/:id/role`，三道防自锁）路由 |
| `api-keys.js` | 101 | API Key 签发与吊销（外部系统调用用） |
| `webhook-store.js` | 196 | 事件回推（HMAC-SHA256 签名 + SSRF 防护）；**订阅 event-bus**：run.finished / approval.pending 的投递方 |
| `event-bus.js` | 136 | 手写 EventEmitter + 进程内总线（单例 bus）：监听器异常隔离、快照遍历；业务代码发领域事件，通知类订阅方（webhook）挂总线上，主链路不依赖通知模块 |
| `pagination.js` | 73 | 分页参数夹紧 + 页元信息（纯函数）；page/pageSize 偏移分页的统一口径（/api/audit、/api/admin/audit、/api/candidates） |
| `scenario-tools/jobseeker/` | 4 文件 | 第四场景「求职简历与面试助手」：诊断 / 改写草稿 / 出题 / 答题反馈四工具，双层反幻觉闸门（原文证据 + 新数字拦截），业务记录落 jobseeker.json |
| `candidates-store.js` | — | （见第 3 层） |

### 第 5 层：运维与交付（不碰业务，出事时兜底）

| 文件 | 行数 | 一句话职责 |
|---|---|---|
| `backup.js` | 247 | 整卷备份（VACUUM INTO 的 .db + tar.gz 打包三类文件目录） |
| `restore.js` | 464 | 备份校验/列表/恢复（路径穿越防护、--force 留底） |
| `logger.js` | 185 | 文件日志（轮转、保留天数） |
| `paths.js` | 70 | 路径单卷布局（APP_DATA_DIR 开关，云上 /app/data） |

**读代码建议顺序**（一天能走完前四步）：`index.js` 的启动段（挂载顺序）→ `/agui` 路由 → `chat-core.js` 的 `prepareChatStream` → `index.js` 的 `createTools` → `rag-vector.js`。这五段串起来就是一次完整问答；其余 29 个文件都是这根主轴上的"挂件"，按层再读。

---

## 二、运行时文件详解

### 1. `index.js`（855 → 现 2580 行）— 入口与协议层

**职责**：Express 服务、工具定义、AG-UI 协议事件编码、RAG 管理端点。

内部可分成三块，边界比较清楚：

| 区块 | 位置 | 内容 |
|---|---|---|
| 工具集合 | `isAttachmentQuery` / `mergeByRank` / `createTools` / `createFrontendTools` / `createApprovalTools` | 模型能调用的全部能力 |
| 协议层 | `aguiToChatMessages` / `/agui` 路由 | AG-UI 输入转 AI SDK 消息、事件流下发 |
| 资源管理 | `/api/upload-doc` 等 6 个端点 | 文档入库、文档列表、会话附件 |

**关键函数**

- `createTools(sessionId)`：工厂函数而非模块级常量。因为附件检索要 `sessionId`，做成常量就只能靠全局变量传，并发时会串号（A 用户检索到 B 用户的附件）。闭包天然隔离。
- `createFrontendTools(definitions, serverTools)`：把浏览器下发的工具定义转成 AI SDK 工具，**不带 `execute`**。同名一律服务端优先——`definitions` 来自请求体，是不可信输入，允许覆盖的话前端就能下发同名 `searchKnowledgeBase` 劫持检索。
- `createApprovalTools()`：同样不带 `execute`，靠协议层把它转成 interrupt，用户确认后才执行。
- `aguiToChatMessages(messages)`：AG-UI 的 `messages` 是扁平的 `TOOL_CALL_*` 事件流，AI SDK 要的是 `assistant(tool-calls) + tool(result)` 结构，这里是两者的翻译层。
- `mergeByRank(lists, topK)`：知识库与会话附件的分数量纲不同（前者 RRF 融合分，后者 cosine），不能直接比 `score`，按名次融合。

**知识点**：Express 中间件与路由、SSE 响应头（`no-transform` / `X-Accel-Buffering: no` 防止缓冲导致"不流式"）、multer 磁盘存储、扩展名白名单、AG-UI 协议事件模型、工具三类执行时机。

**解决的问题**：把"模型能调工具"包装成"前端能消费的流"。难点不在调模型，而在**协议适配**——事件顺序、字段契约、中断恢复。

---

### 2. `chat-core.js`（332 → 现 411 行）— 聊天主链路

**职责**：`/agui` 的实现主体——把 AG-UI 还原出的消息变成一次模型调用。协议（事件编码、SSE 帧）留在 `index.js` 的适配层，这里一行都不出现，所以以后换协议不用动这个文件。

`prepareChatStream()` 是唯一出口，内部五步：

```
trimMessages          裁剪超长上下文（保留最近 10 条以内，清掉悬空 tool 消息）
buildAttachmentSystemPrompt  把本次会话附件清单拼成 system 提示
countImageParts       数本轮消息里实际挂了几张图（决定选不选视觉模型）
attachImagesToLastUserMessage  仅作裁剪兜底：最近一张图补挂到最后一条 user
选模型                 本轮有图 → MODEL_VISION，无图 → MODEL_REASONING
streamText            发起流式请求
```

**关键实现细节**

- `trimMessages`：`structuredClone` 先复制，不改入参；裁剪后如果开头是 `role: 'tool'`，必须 `shift()` 掉——孤立的 tool 消息会让 provider 直接 400（它找不到对应的 tool_call）。
- `toContentParts()`：把字符串 content 和数组 content 统一成 AI SDK 的 content parts。不写这层，数组 content 会被拼成 `"[object Object]"`。
- `streamText` **绝不能 `await`**。await 会等到全文生成完，流式彻底失效（表现为前端卡很久然后一次刷出全文）。这是全项目最容易被改坏的一行。
- `stopWhen: stepCountIs(MAX_AGENT_STEPS)`：多步循环开关。不写这行，AI SDK 默认跑一步就停，模型调完一个工具就结束，不会基于结果继续推理。

**知识点**：token 计数（js-tiktoken / `cl100k_base`）、上下文窗口管理、多模态 content parts、Vercel AI SDK 的 `streamText` / `stopWhen` / `onStepFinish`、消息结构合法性。

**解决的问题**：上下文超限（对话一长就 400 或费用爆炸）、图片无法挂载、多步工具循环开不起来。

---

### 3. `rag-vector.js`（403 → 现 621 行）— 检索引擎

**职责**：文本向量化、向量库读写、双路召回与融合。

**核心函数**

| 函数 | 作用 |
|---|---|
| `getEmbedding` / `getEmbeddings` | 本地 bge-small-zh-v1.5 推理（512 维，mean pooling + L2 归一化） |
| `tokenize` | 中文 bigram + 英文/数字整体，供 BM25 使用 |
| `getBm25Index` | 构建倒排（df / tf / avgdl），带缓存与并发去重 |
| `bm25Search` | Okapi 打分，`k1=1.2, b=0.75` |
| `retrieveCandidates` | 双路各取 `max(topK*4, 20)` 条原始候选 |
| `fuseRRF` | 按名次融合 `Σ1/(60+rank)`，归一到 0~1 |
| `searchVector` | 对外唯一接口，返回 `{score, content, fileName}` |
| `searchWithCandidates` | 返回两路原始候选，供 `inspect` 与将来的 rerank 使用 |
| `getBm25Stats` | 倒排体检：文档数 / 词表 / 平均长度 |

**为什么自己实现 BM25**：Vectra 自带 `queryItems(..., isBm25=true)`，但它要求 metadata 有 `documentId/startPos/endPos` 才能回读原文，否则**静默返回空**；分词器还是英文模型，中文切不动。踩过这个坑才知道"没报错不等于生效"。

**知识点**：embedding 与余弦相似度、BM25（idf / tf 饱和 / 长度归一化）、稀疏检索 vs 稠密检索、RRF 排名融合、缓存失效（`invalidateBm25` 漏调会导致新文档搜不到）、本地模型推理。

**解决的问题**：纯向量检索对"精确串"不敏感——`Retrieval-Augmented Generation` 这种英文全称、`纳税人识别号` 这种专有名词，向量分数会被稀释到 0.40~0.43，跟一堆无关片段挤在一起；BM25 能把它们拉开到 11.99 vs 8.61 的量级差。

---

### 4. `rag-utils.js`（197 → 现 324 行）— 文档解析与切块

**职责**：把 PDF / Markdown 变成干净的文本块。

**关键函数**

- `extractFileText(filePath, ext)`：按后缀分派。Markdown 走 `markdown-it` 渲染再剥标签；PDF 走 `pdf-parse` 的 `PDFParse` 类，`try/finally` 保证 `destroy()` 释放 pdfjs 资源。
- `cleanText(text)`：统一换行、压缩行内空格、去掉 `-- 1 of 1 --` 分页标记、合并竖排单字行。
- `mergeVerticalCharLines(text)`：电子发票这类 PDF 会把"购买方信息"竖着排成单个汉字一行，这里按阈值（单字行占比 > 20%）识别并拼回一行。
- `splitTextIntoChunks(text, 800, 150)`：**三级回退**——段落 → 句子 → 字符窗口。块间保留 150 字符重叠，避免答案正好被切在边界上。

**知识点**：pdf-parse / pdfjs 资源释放、正则零宽断言（`(?<=[。！？；\n])`）、文本清洗、分块策略（语义边界 vs 固定窗口）、重叠窗口的作用。

**解决的问题**：PDF 提取出来的文本很脏（竖排拆字、乱空格、分页符），直接切块会得到大量碎片；切块方式不当则会切断语义，导致检索到了片段但读不懂。

---

### 5. `session-files.js`（158 → 现 301 行，另拆出 session-files-store.js 210 行）— 会话级临时附件

**职责**：用户本次对话临时上传的文件，存内存，向量也算在内存里，**不进长期知识库**。

**关键设计**

- `sessions: Map<sessionId, {files, updatedAt}>`，`SESSION_TTL = 24h` 定时清理，`setInterval(...).unref()` 避免定时器拖住进程退出。
- `MAX_FILES_PER_SESSION = 5`，防止单个会话把内存吃满。
- `searchSessionFiles()`：内存里暴力算点积（向量已 L2 归一化，点积即余弦），不写磁盘。
- 图片走 `addSessionImage`，只存 base64 不做向量化，因为图片由视觉模型直接看。

**知识点**：内存态与持久态的取舍、TTL 与资源回收、`unref()` 的用途、点积等价余弦的前提条件。

**解决的问题**：用户临时上传的发票、简历不该污染长期知识库（否则下次别人的问题会检索到），但又必须能被当前对话检索到。

---

## 三、测试脚本

### `test-agui-protocol.mjs`（830 行）

**性质**：协议契约测试。直接对 `/agui` 发 run，解析 SSE 帧，断言**事件类型、顺序、字段**，不断言模型文案（模型有随机性，断文案必挂）。

前提：服务已在跑。用法：

```bash
npm run test:agui                 # 全部用例
node test-agui-protocol.mjs --list  # 列出用例
node test-agui-protocol.mjs --case=text,rag
```

10 个用例覆盖的能力：

| 用例 | 断言什么 |
|---|---|
| `text` | 基础文本流：RUN_STARTED / STATE_SNAPSHOT / 正文标准三连（TEXT_MESSAGE_START → CONTENT → END）/ RUN_FINISHED；断言**不**下发 MESSAGES_SNAPSHOT（服务端无状态） |
| `server_tool` | 服务端工具：START → ARGS → END → RESULT 闭环 |
| `frontend_tool` | 前端工具只下发调用不给结果（挂起语义） |
| `interrupt` | 审批中断：`outcome=interrupt` 与字段契约 |
| `resume_allow` | resume 允许：执行工具、回传结果、重复 resume 幂等 |
| `resume_reject` | resume 拒绝：不产生副作用 |
| `rag` | 检索工具：TOOL_CALL_RESULT 与 `/sources` 状态增量 |
| `plan` | 多步骤计划：`/plan` 走整数组 replace、status 取值合法、同一时刻最多一个 running、收尾全部进入终态、声明了 tool 的步骤确实被调用过 |
| `long_context` | 历史超过 token 上限时触发裁剪（`CUSTOM:trim_notice`）且仍能正常完成 |
| `bad_request` | 缺 messages 返回 400 |

**知识点**：SSE 帧解析（`data: ` 前缀、`\n\n` 分隔、跨 chunk 的半帧拼接）、契约测试与快照测试的区别、幂等性验证、用 `randomUUID` 隔离测试数据。

**解决的问题**：协议层改动最容易悄悄破坏前端——事件少一个、顺序反了，前端不报错但界面就是不对。这个脚本把"协议正确"变成可回归的。

> `long_context` 替代了原来的 `test-long-chat.js`。旧脚本打的是已删除的 `/api/chat`，而且只 `console.log` 事件、没有断言，跑完还得人眼判断。现在它读 `.env` 的 `MAX_CONTEXT_TOKENS` 自动算填充轮数（默认上限 6000 时约 9 轮），断言服务端确实下发了 `CUSTOM:trim_notice` 且 `droppedMessages > 0`。

### `test-tenant-http.py`（多租户 HTTP 端到端测试，17 条）

需先起服务：`BASE_URL=http://127.0.0.1:3000 python3 server/test-tenant-http.py`。
验证默认路径零变化、非法租户拒绝、两租户同名用户 ID 不同（分库硬证据）、跨租户 token 401、
文档跨租户不可见、管理接口权限闸门。跑完会留下两个 `test-a-*` / `test-b-*` 租户，
加 `--cleanup` 可自动停用。

### `test-tenant-isolation.cjs`（多租户隔离测试，15 条）

阶段 1 的地基验证：默认库路径零变化、原生连接直读一致、两租户各写各读互不可见、
`await`/`setTimeout` 后租户不串、作用域结束自动恢复、未注册/停用/路径穿越被拒。
用 `os.tmpdir()` 独立目录，不碰正式库。命令：`node server/test-tenant-isolation.cjs`。

### 前端子域名租户识别（阶段 3 入口）

`web/src/api/tenant.ts` 从 `location.hostname` 解析租户 ID，前端显式注入 `X-Tenant-Id` 头。
前端也解析一遍的原因是本地 Vite 代理 `changeOrigin:true` 会改写 Host，后端看不到子域名；
header 不受代理影响，本地/生产行为一致。规则和后端 `tenant-resolve.js` 对齐（保留字、
2–48 位合法字符），并排除 IP 字面量（否则 `127.0.0.1` 会被首段 `127` 误判成租户）。

`auth.ts` 的 `authHeaders()` 注入租户头（放在 token 判断之前，保证登录/注册也在正确的库查用户），
`login`/`register` 已改用它；`auth_tenant` 缓存键在租户切换时清旧 token。

使用方式：
- **生产**：DNS 泛解析 `*.yourdomain.com` 到服务，开 `TENANT_HOST_MODE=1`，
  访问 `acme.yourdomain.com` 即可（此时 Host 解析与前端 header 双保险，header 优先）。
- **本地**：浏览器访问 `http://acme.localhost:8082`（Chrome/Safari 自动解析到 127.0.0.1，
  无需改 hosts），Vite 代理把 header 透传到后端。
- 无子域名（裸域名 / localhost / IP）→ 不注入头 → 默认租户，界面与改造前一致。

### 前端路由：`/chat` 与 `/console/*`（`web/src/router/index.ts`）

聊天与管理后台拆成两套路由，后端零改动（`server/index.js` 的 SPA fallback 已把
非 `/api` 的 GET 全回 `index.html`，深链刷新不 404）：
- `/chat` → `views/ChatView.vue`：聊天主场景，右侧面板只留文档 / 候选人 / 记忆，
  顶部另有「控制台」入口。
- `/console/{usage,keys,webhooks,account,members}` → `views/console/ConsoleLayout.vue`
  + 五个现有 Panel 组件原样复用为子路由；全宽展示，表格不再在 420px 窄栏里横滚。
- `App.vue` 瘦身为壳：登录门 + 401 处理 + `<router-view>`。`authed` 提到
  `api/auth.ts` 共享，`setAuthResetHandler` 让壳在登出/401 时清掉 ChatView 局部的
  引擎状态；登出统一回 `/chat`。
- `router.beforeEach` 对 `meta.requiresAdmin` 做前端守卫（普通用户访问
  `/console/members` 弹回用量页）；真权限仍在服务端 `requireAdmin`。

### 前端租户内 RBAC 管理页（`web/src/components/AdminPanel.vue`）

现在挂在 `/console/members`（改造前是 App.vue 面板切换器里的「管理」项，
更早是 SidePanel.vue 的 `v-if="isAdmin"` 页签）。
成员列表、角色标签、停用/启用早已存在，本轮补上「提权 / 降权」：
`PATCH /api/admin/users/:id/role`，二次确认后重拉列表。
前端先算当前租户的 `adminCount`，禁掉「改自己」和「降最后一个 admin」两个按钮，
与服务端三道防自锁同口径；页头显示当前租户 ID（来自 `currentTenantId()`），
避免管理员误以为自己管的是全平台。前端隐藏只是体验，真权限仍在服务端 `requireAdmin`。

### `test-tenant-rbac.py`（租户内 RBAC 端到端测试，18 条）

需先起服务：`BASE_URL=http://127.0.0.1:3000 python3 server/test-tenant-rbac.py`。
验证默认租户零变化、租户首注册用户自动 admin（原子 INSERT 只产生一个）、第二用户 user、
admin 列本租户用户/提权/降权/停用、防自锁（不能改自己、角色白名单）、
跨租户 token 401、普通用户 403、租户 admin 不能碰平台租户表。
租户名带 uuid 后缀，不污染正式库。

### `test-tenant-invite.py`（邀请码防抢注端到端测试，20 条）

需先起服务（自动发码用例要求服务带 `TENANT_INVITE_REQUIRED=1`）：
`BASE_URL=http://127.0.0.1:3199 ADMIN_USERNAME=admin ADMIN_PASSWORD=<强口令> python3 server/test-tenant-invite.py`。
验证创建时显式/自动发码、列表不泄漏 `inviteHash`、无码与错码 403、正确码首用户 admin、
轮换后旧码失效、清除后恢复开放、连续错码 429、默认租户零回归。
生产域名白名单另用 `TENANT_HOST_MODE=1 TENANT_BASE_DOMAIN=example.com` 实例验证：
`acme.example.com` 进 acme 库、`acme.evil.com` 落默认库。

### `test-tenant-quota.py`（租户级每日 Token 配额端到端测试，15 条）

需先起服务（配额闸门在模型调用之前，无需真实模型 Key），且要传 `APP_DATA_DIR`
（种子用量用 python3 内置 sqlite3 直写租户库 `model_usage`）：
`BASE_URL=http://127.0.0.1:3199 ADMIN_USERNAME=admin ADMIN_PASSWORD=<强口令> APP_DATA_DIR=<临时目录> python3 server/test-tenant-quota.py`。
验证设限后未超限放行、种子超限 `/agui` 429（`scope:'tenant'`）、`/v1` OpenAI 风格
错误码 `tenant_daily_token_quota_exceeded`、租户 B 不受租户 A 限额影响、
默认租户无限额零回归、解除限额恢复放行、租户内 admin 设平台限额 403。
种子直写库而不是走真实对话：配额测试只需要「用量 > 限额」这个状态，
造状态走最短路径，不为测闸门先烧真 token。

### `test-batch-upload.py`（批量上传集成测试，11 条）

**性质**：对跑着的服务发真实 multipart 请求（用 curl 构造，避开 Node fetch + ReadStream 的兼容坑），验证 `/api/upload-docs` 的批量语义。前提：服务已启动。

```bash
BASE_URL=http://127.0.0.1:3000 \
TEST_DOCS_DIR=<放测试文件的目录> \
TEST_UPLOAD_DIR=<服务端 uploads 目录> \
python3 server/test-batch-upload.py
```

覆盖：正常批量、部分成功（损坏 docx 夹在中间不影响前后）、格式整批拒绝（400）、超文件数（400）、孤儿文件清理、单文件接口兼容、覆盖幂等。

---

## 四、评测工具（`eval/`）

这一组回答的是"改完到底有没有变好 / 有没有弄坏老功能"，而不是"我觉得变好了"。
共六层，全部**离线可跑**（不调模型、不联网、不需要服务启动）；统一入口 `npm run eval:all`
一次跑完六层，改完代码最快反馈用 `npm run eval:quick`（只跑业务逻辑层①②③）。

| 层 | 脚本 | 用法 | 作用 |
|---|---|---|---|
| ① 业务逻辑 | `run-behavior.js` + `behavior-golden.json` | `npm run eval:behavior -- <tag>` | 32 条确定性用例：图片挂载（10）+ 计划状态机（9）+ 记忆衰减（6）+ 记忆分层（7），按声明式 expect 校验，落 `results/behavior-<tag>.json` |
| ② 工具降级 | `test-weather.cjs` | `npm run test:weather` | 8 条：超时重试 / 连续失败 / 并发去重 / 缓存 / 阶段播报 / keep-alive 实测 |
| ③ 记忆存储层 | `test-memory.cjs` | `npm run test:memory` | 68 条：幂等写入 / 长度截断 / 归属校验 / 软取代 / 衰减分档 / 加权淘汰 / 淘汰保护刚写入项 |
| ④ 检索质量 | `run-eval.js` + `eval-dataset.json` | `npm run eval -- <tag>` | 20 题，hit@1/3/5、MRR、分类统计，落 `results/<tag>.json` |
| ④ 对照 | `compare.js` | `node eval/compare.js <a> <b>` | 逐题对比两次结果，列出名次变化与"改善/退化"条数 |
| ④ 语料 | `ingest-corpus.js` | `npm run eval:ingest` / `--list` | 从固定语料重建向量库，保证检索评测语料一致 |
| ⑤ 生成式 UI | `web/src/ui/spec.selftest.ts` | `node --experimental-strip-types ...` | 18 条：`normalizeBarChart` 脏数据鲁棒性 |
| ⑥ 记忆端到端 | `test-memory-e2e.cjs` | `npm run test:memory-e2e` | 36 条：写入 → 向量索引 → 检索 → 分层注入 → 盖章 → 软取代 → 淘汰 → 淘汰同步清索引 → **并发回归**（要加载 embedding 模型，故不进 quick） |
| 统一入口 | `eval-all.js` | `npm run eval:all` / `eval:quick` | 串起六层，任一层失败则整体退出码 1 |

**为什么要分层、且业务层必须确定性**：检索质量用 hit@k/MRR（有排序、有灰度），但图片挂错、
计划乱跳这类 bug 是"输入确定、输出也该确定"的——用模型去测只会引入随机性，反而测不出回归。
所以把它们固化成毫秒级断言（`plan-core.js` 抽成纯函数模块，index.js 与评测共用同一份，
保证"跑的代码"和"测的代码"是同一份，不会漂移）。

**记忆层为什么拆成三层**：存储层是纯同步逻辑（毫秒级）、LLM 判定层必须调模型（花钱、要网络）、
端到端要加载 embedding 模型（首次几十秒）。三层分开，日常回归跑 ①③ 就够，
判定层用 `node test-memory-judge.mjs` 单独验（14 条，真实调 DeepSeek）。

**指标定义**

- `hit@k`：正确答案所在片段是否出现在前 k 条。
- **严格口径**：文件名匹配 **且** 片段包含 `expectKeywords` 里**任一**关键词，两个条件都满足才算命中。只用文件名匹配会自我欺骗——文件对了但片段是无关段落，模型照样答不出来。
- `MRR`：`1/正确排名` 的平均值，衡量"排得有多靠前"，比 hit@k 更细。
- `文件级 hit@3` 与 `严格 hit@3` 的差值 = "文件找到了但片段没对上"的数量。
- 行为层用**通过率**（32/32）+ 按分组统计，失败时打印具体断言路径与实际值（如 `steps.0.status 实际 skipped / 期望 done`）。
- 衰减类用例必须**显式传固定基准时间**：`decayFactor` / `memoryScore` 默认用 `Date.now()`，
  不固定时间的话同一份数据集每次跑结果都可能不一样（这正是第一版用例 8/13 失败的原因）。

**知识点**：检索评测方法（hit@k / MRR / 严格口径）、对照组思维（baseline → cleaned → rrf 三份快照）、
Golden Set 分层（确定性业务逻辑 vs 概率性检索质量）、单一事实源（纯函数抽出给生产与评测共用）、
数据治理优先于算法调参、评测分层（纯逻辑 / 调模型 / 端到端，按成本与反馈速度分级）。

**解决的问题**：改检索最怕"感觉变好了"。这批数据上就验证过一次：只删掉一篇 21 段同质链接的"磁铁文档"，hit@3 从 80% 涨到 95%，比改任何参数都有效。业务逻辑层则锁住了本轮踩过的全部坑——历史图误挂、纯文本误判视觉、计划自引用、旁支工具乱推进、有正文被判 skipped、记忆衰减档位写错——以后任何改动一跑就知道老 bug 有没有复活。

---

## 四之二、跨会话长期记忆（v6 重构）

原来记忆只有 75 行、四个能力做不出来（软取代、重要性淘汰、时效衰减、按需检索）。
现在拆成四个模块，SQLite 是唯一事实来源，向量索引是可重建的缓存。

| 模块 | 行数 | 职责 |
|---|---|---|
| `memory-store.js` | 425 | SQLite 事实来源：CRUD、软取代、衰减计算、加权淘汰（带保护项）、分类分层 |
| `memory-vector.js` | 520 | 记忆索引：独立 vectra 目录、串行队列、**独立 BM25 倒排 + RRF 混合检索**、对账、自愈 |
| `memory-judge.js` | 280 | LLM 判定：ADD/UPDATE/NOOP + 规范化内容 + 重要性 + 分类；`extractFacts` 对话事实抽取 |
| `memory-context.js` | 250 | 注入策略：核心全量 + 一般按需检索 + 盖章 + **query 意图路由** |
| `memory-write.js` | 180 | 写入统一链路（去重→粗筛→判定→落库→向量→容量）；工具与自动抽取共用 |
| `memory-auto.js` | 140 | 一轮对话结束后的异步事实抽取（fire-and-forget，不阻塞响应） |

**为什么记忆索引要独立于知识库索引**：知识库检索是 BM25 + 向量混合，BM25 靠"词在整个语料里的
df/idf"打分。记忆写进同一个索引，"用户""叫""小明"这类高频词的 df 被几十条记忆抬高，
文档片段的关键词打分被整体压低——不报错，但知识库检索质量下降且极难归因。
两套索引物理隔离（`PATHS.MEMORY_INDEX_DIR` vs `PATHS.VECTOR_INDEX_DIR`）后互不影响。

**为什么记忆索引必须加串行队列（实测踩过的坑）**：vectra 的 `LocalIndex` **没有任何并发保护**——
写盘用 `fs.writeFile`（不是"写临时文件 + rename"的原子替换），且用实例字段 `this._update`
表示"当前更新"，`endUpdate()` 会把它清空。两个写操作重叠时：
① 两次 `writeFile` 交错 → `index.json` 内容混杂 → `JSON.parse` 抛
`Unexpected non-whitespace character after JSON`，索引文件损坏；
② 一个写清空 `_update` 后另一个继续操作 → `TypeError`。
实测在"批量删除被淘汰记忆"这步当场复现（`Promise.all` 并发删除）。
损坏后的索引会形成死锁：检索一直失败，而 `reconcileIndex` 也要读索引，读不了就补建不了。
所以 `memory-vector.js` 给同一索引实例上的**所有**操作（读写都算）排进一条进程内串行队列；
embedding 计算放在锁外，不占队列。批量删除用 vectra 的 `deleteItems(ids)`（一次写盘）。

**索引损坏自愈与它的可观测性**：`ensureIndexHealthy()` 检测到解析失败就删目录重建。
注意区分"索引还不存在"（`listItems()` 抛 `Index does not exist`，属正常新建流程）
与"索引真损坏"。自愈会让功能恢复，但会把病因藏起来，所以额外暴露
`rebuildCount`（进程内累计自愈次数）——它增长就说明索引被写坏过，正常情况下长期为 0。
`GET /api/memory` 的索引体检里会带上这个字段。

**为什么记忆检索加了 BM25 + RRF（2026-11-18）**：纯向量对语义偏好很好用，但对**精确标识符**
无能为力——"工号 A10086""合同编号 HT-2026-001"这类信息的向量会把编号糊掉，召回不到。
BM25 靠罕见 token 的高 idf 正好兜住这一类。两套算法各有盲区（BM25 对同义改写完全无效），
所以用 RRF 按名次融合两路。关键约束：**记忆 BM25 的 df/idf 统计必须独立**——
数据源取 SQLite 的有效记忆（`listActiveMemories`），缓存按 userId 分隔，写操作后调
`invalidateMemoryBm25()`，绝不复用文档侧的倒排表。只复用无状态的 `tokenize`（中文 bigram）。
`searchMemories(userId, query, topK, {useBm25})` 的第 4 参由 `memory-context.js` 的意图路由传入：
query 含数字/英文标识符才开 BM25，纯中文问句只走向量（避免短句语料上 BM25 噪声挤掉相关记忆）。
开关：`MEMORY_HYBRID_SEARCH=0` 全关，`MEMORY_BM25_ROUTE=0/1/2` 关/按意图/全开。

**为什么抽出 `memory-write.js` 并把 `extractFacts` 接进生产**：原 `remember` 工具的写入链路
（精确去重→向量粗筛→LLM 判定→落库/软取代→补向量→容量维护）写在 `index.js` 里；
现在自动抽取也要写记忆，若各写一份必然分叉（一个做软取代一个不做、一个保护新记忆一个把它淘汰掉）。
所以收敛成 `writeFactWithJudgement()` 一个函数，工具与自动抽取都调它。
`autoExtractFromRun()` 在一轮对话结束后 fire-and-forget 调 `extractFacts`，再逐条走判定；
同批次已写入的事实通过 `extraCandidates` 传给后一条判定，避免"偏好简洁"和
"不喜欢表格希望简洁"两条同义事实各自判 ADD 同时入库（真实 LLM 实测复现过）。
开关：`MEMORY_AUTO_EXTRACT=0` 关掉自动抽取，回到"只靠模型主动调 remember"的旧行为。

**为什么纯向量阈值做不了语义去重（实测结论）**：用项目自己的 `bge-small-zh-v1.5` 测"一句话事实"，
真同义组 0.6692~0.9209，不同事实组 0.6598~0.8189，主题相近但事实相反组 0.8090~0.9322——
**三组区间交叠，不存在可行阈值**。最扎心的一对：「用户周一开会」↔「用户周五开会」= 0.9264
（事实相反），比真同义的「花生过敏」↔「花生有严重过敏反应」= 0.9209 **还高**。
原因：极短中文事实句的相似度由"句式模板 + 主题词"决定，不是"语义是否等价"。
所以流程必须是「向量粗筛 → LLM 判定」，这正是 Mem0 两步法的由来，不是过度设计。
复跑命令：`npm run eval:probe-memory`。

**为什么衰减不参与淘汰**：`memoryScore = importance × decay` 直接用于淘汰时，
「用户对花生过敏」（importance 95、300 天没被召回）= 28.5 分，
「用户今天想喝咖啡」（importance 20、刚用过）= 30 分——重要的记忆被淘汰了。
根因是把两件事混成一件：Mem0 明确区分 decay（检索时重排，nothing gets removed）
与 eviction（真删除）。现在淘汰是两级的：先按 importance 降序（硬约束），
importance 相同才按 `memoryScore`（含衰减）排。

**ADD-only 软取代**：原来规则是"必须先 forget 再 remember"，而 forget 按内容精确匹配、
模型得逐字复述原文——模型一旦忘了先删，两条矛盾记忆就无标记共存，注入时只能靠日期让模型猜。
现在 `superseded_by` 字段让"新事实取代旧事实"成为数据状态：正确性从"依赖模型自觉"
变成"由数据层保证"。被取代的旧记忆保留在 SQLite 里可回溯，但不再注入、也不再进向量索引。

---

## 四之三、Node 运行时能力：异步上下文 + CPU 密集任务隔离（2026-11-18）

这一节记录两件事：把"当前是谁"从层层传参改成异步上下文自动传递；
把 CPU 密集的 embedding 推理从主线程挪到 worker 线程。

### 1. 请求上下文（`runtime.js` + `auth.js`）

`runtime.js` 早就有 AsyncLocalStorage，但当时只挂了 `requestId`（为了给日志打标）。
现在扩展成完整的请求上下文：

| 函数 | 作用 |
|---|---|
| `getContext()` | 取当前异步链上的完整上下文 |
| `getUserId()` | 取当前用户 id |
| `setContext(patch)` | 浅合并补充字段（鉴权后发布身份用） |

**为什么业务代码需要它**：记忆读写按 userId 隔离、审计记 actor、配额按用户计、
向量检索按 userId 圈定可见范围——这些函数都在调用链深处
（工具执行 → 记忆判定 → 向量检索）。要拿到 userId 只有两条路：
层层传参（每加一层调用改一次签名，漏传不报错，直接导致 A 用户读到 B 用户的记忆），
或者从异步上下文取（不改任何函数签名）。所以选了后者。

**为什么 `setContext` 是改同一个 store 对象，而不是重新 `run()` 一个新 store**：
ALS 的 store 在 `run()` 作用域内是同一个对象引用，改属性后所有后续异步调用立即看到新值。
若每次 `run()` 新开 store，已经在飞的异步任务仍指向旧 store，
会出现"身份改了但旧任务读到旧身份"的竞态。

**身份在哪发布**：`auth.js` 的 `requireAuth` 在两条凭证分支（API Key / session）
确定身份后各调一次 `publishIdentity(req.user)`，把 userId/username/role 写进上下文。

**验证**：`test-async-context.cjs` 13 条，其中最关键的是「4 个并发请求的身份全程未串号」——
用不同长度的 sleep 打乱完成顺序，断言每个请求在异步链深处读到的始终是自己的 userId。
这是数据越权的最后一道防线，不能只测"能读到"，必须测"不会串"。

### 2. embedding worker（`embedding-pool.js` + `embedding-worker.js`）

**问题**：`@xenova/transformers` 在 Node 下走 onnxruntime-node，`session.run()` 是**同步**的。
`await extractor(...)` 只是把同步结果包进 Promise，await 前后并没有让出事件循环——
主线程在这段时间完全不处理任何事件。

**实测（`npm run eval:probe-blocking`）**，event loop lag（定时器实际触发 - 计划触发）：

| 场景 | 耗时 | lag 峰值 |
|---|---|---|
| 基线（无 embedding） | — | 3ms |
| 单条推理（检索） | 5ms | 无明显影响 |
| 50 段批量（文档入库） | 219ms | **209ms** |
| 200 段批量（大文档入库） | 820ms | **810ms** |

结论：一次文档入库会把整个进程堵住 0.2~0.8 秒，期间所有并发请求一起卡。

**做法**：主线程只收发消息，推理在 worker 线程跑。改造后 100 段批量推理 374ms，
**event loop lag 峰值 1ms**（见 `test-embedding-worker.cjs`）。

**降级是必须的**：worker 挂了（模型文件损坏、内存不足、平台限制线程数）时，
自动退回主线程同步推理——慢一点但功能正常。直接抛错会把局部故障放大成全局故障。
连续失败 3 次后永久关闭 worker 通道，全部走降级，避免"启动就崩→重启→又崩"的无限循环。

**worker 与主线程的向量必须逐位一致**：两条路径用的是**完全相同的调用方式**
（pipeline 直接吃数组），不做任何"优化"。如果两边算法有细微差别，同一条内容会得到
两个不同向量，检索结果会飘——那种 bug 极难排查。测试里用严格相等（不用近似）断言。

**踩坑：worker 会阻止进程退出（Node 机制，不是本项目的 bug）**：
主线程只要挂了 `worker.on('message')`，就会建立一个活跃的 MessagePort 持有事件循环，
**`worker.unref()` 抵消不掉它**。实测对照（Node 22）：

| 组合 | 进程能否自行退出 |
|---|---|
| 无 message listener | ✅ |
| 有 message listener | ❌ |
| 有 message listener + `unref()` | ❌ |

后果很实际：CLI 工具（`eval/ingest-corpus.js`）、测试脚本用完 embedding 后挂住不退出，
CI 一直等到超时。

**解法：worker 空闲自毁**。worker 内部在任务结束后启动空闲定时器，到期没人用就自己退出；
主线程收到 `__idle_exit__` 通知后把 worker 置空，下次调用时重建。
空闲时长自适应——干过 3 个以上任务的 worker 给 5 分钟（高频服务几乎不重建），
一直闲着的给 30 秒（短命脚本能尽快干净退出）。
配置项：`EMBEDDING_IDLE_MS`（默认 30000）、`EMBEDDING_BUSY_IDLE_MS`（默认 300000）。

**进程退出时的兜底**：`embedding-pool` 注册 `beforeExit` 钩子回收 worker；
`runtime.js` 的优雅关闭 `finish()` 里也调 `terminate()`——worker 持有模型内存，
不回收等于把内存留给操作系统慢慢回收。

**可观测**：`GET /api/health` 返回 `embedding` 字段（worker 是否存活、挂起任务数、
连续失败次数、是否已永久降级、最后一次错误），运维一眼能看出当前跑在哪条路径上。

### 3. 新增测试与命令

| 脚本 | 命令 | 覆盖 |
|---|---|---|
| `test-async-context.cjs` | `npm run test:async-context` | 13 条：上下文读写、穿透 await/定时器、长连接稳定、**并发不串号**、无上下文降级 |
| `test-embedding-worker.cjs` | `npm run test:embedding-worker` | 13 条：向量逐位一致、lag < 50ms、批量正确性、降级路径、worker 回收 |
| `probe-embedding-blocking.cjs` | `npm run eval:probe-blocking` | 阻塞实测：基线 / 单条 / 50 段 / 200 段 四档 lag 对比 |

**测试有效性的验证（变异测试）**：把 `runWithFallback` 里的 worker 调用换成直接走降级，
`test-embedding-worker.cjs` 立刻从 13/13 变成 10/13——lag 断言从 <50ms 变成 386ms，
证明这条断言真的测到了 worker 路径，不是永远绿的摆设。

**注入策略**：核心记忆（identity / constraint / importance ≥ 80）无条件全量注入；
一般记忆按当前问题做向量检索 top-8，重排公式是「向量相关度 × 衰减系数」。
检索失败或召回为空时降级到"按加权分取前 N 条"——保证"用户是谁""对什么过敏"永远不丢。

**注入带 id**：原来记忆没有 id，模型要删一条必须逐字复述原文，措辞差一个字就删不掉。
现在每条带 `[id=N]`，`forget` 工具同时支持 `id` 与原文两种入参。

**踩坑记录**：
- `decayFactor` 默认用 `Date.now()`，golden set 里必须显式传固定基准时间，否则用例不可重复。
- 对账时若把"被取代的历史记录"也算进应有集合，索引会比有效记忆多出条目——被取代的旧记忆
  既白占召回位，又会给 LLM 判定喂一条已被推翻的旧事实。`reconcileIndex` 现在只认有效记忆。
- `prepareChatStream` 必须保持**同步**（await 掉 streamText 会让流式失效），
  所以异步的记忆检索拆到 `memory-context.js`，由路由层先 await 出结果再传进去。
- **并发写会把索引文件写坏**（详见上文"为什么记忆索引必须加串行队列"）。
  这条踩坑还带出一个方法论教训：**修复它的自愈机制会把 bug 变成一条永远绿的测试**——
  只断言"索引还能读"根本发现不了损坏（自愈已经把索引重建好了）。
  断言必须落在可观测指标上（`rebuildCount`），并且用**变异测试**验证用例真的有效：
  把队列改成 `fn()` 直接执行，用例必须立刻报错。

**新增端点**：`POST /api/memory/reindex` —— 补建存量记忆的向量（功能上线前写入的记忆没有向量，
检索召回率会明显偏低）。`GET /api/memory` 改为只返回有效记忆。

**"什么时候该调 reindex"由系统判断，不用靠猜**：`GET /api/memory` 现在会做索引体检，
比对「SQLite 有效记忆数」与「向量索引条数」，不一致就返回 `indexOutOfSync: true`，
前端「记忆」页显示告警并给一个「重建索引」按钮。三种需要重建的场景：
① 记忆功能上线前写入的存量记忆（那时还没有独立索引目录）；
② 换机器部署 / 备份只带了 `.db` 没带 `vector-index` 目录；
③ 手工删过索引目录。
平时不需要手动调——新增、删除、被取代的记忆都会自动同步索引。

---

## 五、端点清单

> 当前端点已扩到 25+ 个（P0–P2 与产品化阶段陆续新增：API Key、Webhook、账号管理、`/v1` OpenAI 兼容层、`/api/branding` 等）。完整清单与每个端点的请求/响应示例见 **`PRODUCT-GUIDE.md` 第 3.6 节速查表**。这里只保留主链路六端点与历史决策。

单协议：**只有 `/agui` 一个聊天入口**，其余 5 个都是资源管理端点，全部有前端调用方。

| 端点 | 前端是否调用 | 说明 |
|---|---|---|
| `POST /agui` | **是（主链路）** | ChatEngine 走这里，AG-UI 协议，唯一的聊天入口 |
| `GET /api/documents` | **是** | 左侧文档栏 |
| `POST /api/upload-doc` | **是** | 单文件上传 → 解析 → 切块 → 覆盖同名旧片段 → 入库，一次完成（前端单文件/多文件都走批量端点，此端点保留供外部集成兼容） |
| `POST /api/upload-docs` | **是** | 批量上传（2026-11-26 新增）：`array('files',20)` 一次收多个，逐文件独立入库、部分成功，返回 `{total,succeeded,failed,results}`；与单文件共用 `ingestOneDocument()` |
| `POST /api/documents/delete` | **是** | 按文件名删全部片段 |
| `POST /api/session-files/upload` | **是** | 会话附件上传（文档解析成文本、图片转 base64，都不进知识库） |
| `POST /api/session-files/delete` | **是** | 删会话附件 |

**已删除的 5 个端点及原因**

| 端点 | 删除原因 |
|---|---|
| `POST /api/chat` | 早期自研 SSE 端点。同时维护两套协议，每次改裁剪/附件逻辑都要做两遍回归，收益小于成本。长上下文诊断能力已迁到 `test-agui-protocol.mjs` 的 `long_context` 用例 |
| `POST /api/embedding-add` | 接收前端传来的 `chunks` 直接入库，等于绕过文件解析——任何人都能往知识库写任意文本（语料投毒），还能用同名覆盖已有文档。现已并入 `/api/upload-doc` |
| `POST /api/search-knowledge` | 无调用方。`npm run inspect` 信息更全（带 `dense#N` / `bm25#N` 双路排名） |
| `GET /api/vector-list` | 无调用方。`GET /api/documents` + `npm run inspect` 已覆盖 |
| `POST /api/vector-clear` | 无调用方，且**没有鉴权**——部署到公网后一次 POST 就能清空知识库。清库改为本地删 `vector-index/` 目录或重跑 `npm run eval:ingest` |

**为什么不需要 `/api/embedding-add` 这种"纯文本入库"接口**：`eval/ingest-corpus.js` 需要绕过文件解析时，是直接 `require('../rag-vector')` 调 `batchInsertEmbedding` 的，走进程内调用，不需要开一个 HTTP 口子把写权限交给浏览器。

---

## 六、一次请求的完整链路（2026-11-13 更新：含中间件链）

```
浏览器 ChatEngine
   │  POST /agui  { messages, threadId, forwardedProps.sessionId, state }
   ▼
index.js  启动段（挂载顺序 = 安全边界，顺序错了就是 3.10 那个事故）
   ├─ assertProductionConfig()   security.js  生产缺配直接拒启
   ├─ attachSecurity()           CORS / 安全头 / 请求体上限
   ├─ attachRequestContext()     请求 id、计时
   ├─ express.static(web/dist)   静态托管【必须在 requireAuth 之前】
   ├─ /api/health、/api/branding 公开端点（探针不带 token / 登录页要品牌）
   ├─ app.use(requireAuth)       总闸门：session 或 API Key 二选一
   ├─ /api/auth、/api/admin、accountRouter、/v1/chat/completions
   └─ licenseGate()              只拦登录/注册（默认不阻断）
   ▼
index.js  /agui 路由
   ├─ 限流（rate-limit）→ 配额检查（quota）→ prompt 注入防护（prompt-guard）
   ├─ 会话归属校验 claimSession（sessionOwners，防止用别人的 sessionId）
   ├─ hydrateSessionImages()    先按 fileId 回填会话图片（必须在下面这步之前）
   ├─ aguiToChatMessages()      扁平事件 → AI SDK 消息结构；图片挂回它上传时的那条消息
   ├─ 历史回填（threads-store：threadId → 历史消息 + state）
   ├─ prepareChatStream()       chat-core.js
   │     ├─ trimMessages()                超长则裁剪
   │     ├─ buildAttachmentSystemPrompt() 注入附件清单
   │     ├─ countImageParts()             数本轮挂了几张图（选模型用）
   │     ├─ attachImagesToLastUserMessage() 仅在裁剪把图删掉时兜底补一张
   │     └─ streamText({ stopWhen: stepCountIs(5) })
   │           │
   │           ├─ 模型决定调用 searchKnowledgeBase
   │           ▼
   │        createTools().searchKnowledgeBase
   │           ├─ searchVector()        rag-vector.js  向量 + BM25 → RRF
   │           ├─ searchSessionFiles()  session-files 附件（磁盘惰性回填）
   │           └─ mergeByRank()         两源按名次融合 → { text, sources }
   │           ├─（模型也可能调 MCP 工具 → mcp-client 转发 → 需审批则发
   │           │   interrupt 事件，前端弹卡，恢复后继续）
   │           └─ 工具结果回填，模型继续生成（最多 5 步）
   ▼
落库与记账（RUN_FINISHED 前后）
   ├─ threads-store 保存完整消息快照（刷新后能恢复的依据）
   ├─ usage-store 记 token 用量 → quota 计数
   ├─ audit 写敏感操作（工具审批、配额超限）
   ▼
SSE 事件流：RUN_STARTED → 文本增量 → TOOL_CALL_* → STATE_DELTA(sources) → RUN_FINISHED
   ▼
前端渲染：正文 / 思考过程 / 工具卡片 / 引用来源
```

> 想亲手追一遍：`node index.js` 启动后，开两个终端——一个 `tail -f logs/`（文件日志，logger.js 轮转），一个浏览器 Network 面板看 `/agui` 的 EventStream。日志里的每个函数名都在上面这张图里。

---

## 七、可以怎么用这份地图

**如果只想跑起来**：

```bash
npm install
# .env 里配 DEEPSEEK_API_KEY（可选 MAX_CONTEXT_TOKENS / MODEL_* ）
node index.js
```

> 项目没有配 `dev` 脚本，也没有 nodemon。改完代码要手动重启，这一点和前端的热更新不一样，容易误判"改了没生效"。

**如果改了检索，验证顺序**：

```bash
npm run inspect                                   # 先看两路是否都在干活
npm run eval -- 你的tag                            # 跑指标
node eval/compare.js rrf 你的tag                   # 对照上一次，看退化
```

**如果改了协议层，验证顺序**：

```bash
npm run test:agui
```

**已经没有可以删的文件了**：`test-long-chat.js` 与 5 个无调用方的端点已在这次清理中移除，`uploads/`、`vector-index/` 是运行时数据且已 gitignore。以后新增端点时，先确认它有调用方——两个入口都叫"聊天"时，代价是双份回归。

**哪些文件别动**：`chat-core.js` 里 `streamText` 不能加 `await`；`rag-vector.js` 里新增/删除片段必须调 `invalidateBm25()`；`index.js` 里前端工具同名必须以服务端为准。这三处都是"改错了不报错、但功能静默失效"的位置。

**如果用 AI 辅助开发（跨编辑器通用）**：项目在 `.workbuddy/skills/` 固化了可复用工作流，目前有 `add-tool`（新增一个工具的五步流程 + 上面三个雷区 + 验收清单）。这套 skill 遵循 Agent Skills 规范（`SKILL.md` = YAML frontmatter + Markdown 指令），Trae 等编辑器也认，只是发现目录不同（Trae 是 `.trae/skills/`）。

- `.workbuddy/skills/` 是**唯一事实源**，要改 skill 只改这里；
- 改完跑 `bash scripts/sync-skills.sh`，一键同步到 `.trae/skills/`（幂等，可反复跑）；
- skill 内容属于"怎么开发这个项目"的元信息，不参与运行时，也不影响 3000 端口。

---

## 八、知识点速查

| 想知道什么 | 看哪里 |
|---|---|
| 流式响应怎么实现的、为什么不流式 | `index.js` `/agui` 的响应头 + `chat-core.js` `prepareChatStream` |
| 多步工具循环怎么开的 | `chat-core.js` 的 `stopWhen: stepCountIs(MAX_AGENT_STEPS)` |
| 工具为什么分三类 | `index.js` `createTools` / `createFrontendTools` / `createApprovalTools` 的注释 |
| 中断与恢复怎么做的 | `index.js` `INTERRUPT_PREFIX` / `executeApprovalTool` + 测试用例 `interrupt`/`resume_*` |
| 上下文裁剪怎么做的 | `chat-core.js` `trimMessages` |
| 图片怎么发给模型的 | `index.js` `aguiToChatMessages(resolveImage)` 按消息就地挂 + `chat-core.js` `toContentParts` / `countImageParts` / `attachImagesToLastUserMessage`（裁剪兜底） |
| RAG 索引怎么建的 | `rag-utils.js` `splitTextIntoChunks` + `rag-vector.js` `batchInsertEmbedding` |
| 为什么 BM25 能救精确串 | `rag-vector.js` `tokenize` / `bm25Search` |
| 两路怎么融合的 | `rag-vector.js` `fuseRRF` |
| 检索效果怎么量化 | `eval/run-eval.js` + `eval/compare.js` |
| BM25 到底有没有生效 | `npm run inspect` |
