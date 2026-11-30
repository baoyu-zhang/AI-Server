# 更新日志

本项目所有值得记录的版本变更均记于本文件，格式遵循 Keep a Changelog 风格，
版本号采用语义化版本。当前处于「第二阶段：能签」，产品尚未正式商用。

> 版本号与根 `package.json` / `server/package.json` / `web/package.json` 保持一致
> （三处均为 `1.0.0`，CI 静态门禁会断言三者同步）。

## [Unreleased]

### 新增

- **上下文裁剪事故修复（MAX_CONTEXT_TOKENS）**：实测复现并修复「模型一本正经否认自己
  说过的话」——1+1 在会话第 1 轮被裁掉后，模型连续 4 轮坚称「没做过任何计算」，甚至
  「核对」出 calculator 从没被调用（落库证据显示每轮输入都完整带着 calculator 的 tool
  消息）。根因链：离线包 `.env.example` 没带 `MAX_CONTEXT_TOKENS` → 客户机回退到代码
  默认 1000 → 带简历 RAG 的会话输入实测 4159 token 触发裁剪 → 开头的 1+1 交换整段被切。
  修复三件套：① 代码默认值 1000 → 6000；② 交付模板 `.env.example` 新增
  `MAX_CONTEXT_TOKENS=8000`（含事故说明注释）；③ 新增 `test-context-trim.cjs` 回归
  （10 断言：默认值下限、事故形态历史在 6000 下不触发裁剪、calculator 的 tool 结果与
  assistant 回答必须保留、强制裁剪时 tool 消息不成对不保留、最近一条 user 提问永不丢）。
  已用真实 AG-UI 链路复验：同批历史回放后模型明确答出「之前的计算结果是 1 + 1 = 2」。
- **一键安装入口自动识别本机环境**：`一键安装.command` 现在先探测 docker，
  客户机正常就直接装；开发机 Mac 无 Docker Desktop 但跑着 Lima VM 时，自动把 docker
  指向 VM daemon、重建 socket 软链、建 3000 端口转发，再走同一安装流程。
  一个入口覆盖客户机和本机，不用记点哪个。实测本机 EXIT=0 全验收通过，客户机行为不变。
- **本机双击配置内网网关**：新增 `scripts/配置网关.command`（演练/本机用，不进客户交付流程）。
  双击引导填网关地址/Key/四个模型名，只改 `.env` 网关字段（账号/密码/密钥/数据不动），
  重启容器后验接入点并发真实对话确认网关通。本机特有：网关跑在 Mac 上时地址填
  `192.168.5.2:<端口>/v1`（VM default 路由=Mac），不能填 127.0.0.1（容器自己）。
  实测接入点 custom + 对话两次调用（MODEL_REASONING 流式 / MODEL_JUDGE 非流式）全过。
  支持 GW_URL/GW_KEY/GW_MODEL_* 环境变量非交互预填。
- **开发机 Mac 本机一键安装入口**：新增 `scripts/本机一键安装.command`（演练用，
  不进客户交付包）。本机无 Docker Desktop 时，双击自动把 docker 指向 Lima VM daemon、
  重建 socket 软链、用 Lima 的 ssh.config 建 3000 端口转发，再调用包内 install.sh。
  实测 EXIT=0 全部验收通过，本机可直接访问/登录系统。

### 修复

- **中文 heredoc 变量跨平台崩溃**：安装报告里 `镜像：$IMAGE（架构`、`HTTP $VERIFY_HTTP，`
  等写法在 macOS 默认 locale 下把全角标点当变量名字符，`set -u` 下报
  `unbound variable` 崩在安装完成前；Linux VM 不复现所以前几轮演练漏掉。
  报告段变量统一改为 `${VAR}`，同类 `$arg（` 一并修复。

- **假内网网关演练工具**：新增 `scripts/fake-internal-gateway.mjs`（仅仓库内，
  不进客户交付包），扮演客户 OpenAI 兼容内网网关，同时支持流式/非流式响应并把
  每次调用的模型名写日志。用于演练 #4「网关接通后的真实 AI 对话」——实测一次对话
  打网关两次、模型名分别是 `MODEL_REASONING`（流式主对话）与 `MODEL_JUDGE`（非流式记忆
  判断），均未回落官方默认名。

- **离线包一键安装 + 自动验收**：新增 `scripts/install-offline.sh`，随包打成
  `install.sh`，并附 macOS 双击入口 `一键安装.command`、复核入口 `验收检查.command`
  与 `使用说明.txt`。客户只需运行一个入口，脚本自动完成：环境自检（Docker/daemon/
  CPU 架构/compose）→ `SHA256SUMS` 完整性校验 → 镜像导入 → 现场生成 `.env`
  （强随机密码与签名密钥本地生成）→ `compose up -d --no-build` → 自动验收
  （容器 healthy + `/api/health` ok/ready + 前端 200 + 内网网关探测）→ 写
  `INSTALL-REPORT.txt`。支持 `--check`（只验收）、`--force`（重配重装）、
  `--non-interactive`（批量交付）。失败时打印中文原因、容器日志尾部与排障命令。
  Docker 本身不在安装包内（客户机前置条件），架构不匹配直接拒绝安装。

- **场景插件化：底座与业务解耦，换场景不用重装底座**：
  - 新增 `server/scenario-registry.js` 场景注册表：业务字段名、允许的文档类型、
    必填业务 id、实体/参照字段全部由场景声明，检索层改为白名单驱动
    （`rag-vector.js` 不再硬编码业务字段名）。
  - 业务工具从 `server/index.js` 抽出为 `server/scenario-tools/<场景id>/` 插件，
    底座只负责通用工具 + 加载当前场景插件；插件契约：`serverTools` / `approvalTools` /
    `approvalMessage` / `executeApproval` / `onDocumentIngested` / `routes`。
  - 切换场景只需一个环境变量 `SCENARIO=recruitment|contract`，默认 `recruitment`
    与改造前行为一致；`/api/health` 新增 `scenario` 字段返回当前生效场景，
    启动日志新增 `[scenario]` 行。
  - 新增合同条款审查场景 `server/scenario-tools/contract/`：三服务端工具 + 审批工具 +
    五维度 RUBRIC（付款 25 / 责任 25 / 期限 20 / 知识产权 15 / 争议 15）+ 合同状态机。
  - 验证：`test:scenario` 26/26（含源码级断言——底座不得再出现招聘符号）、
    `test:contract` 23/23、`test:e2e-scenario` 43/43（真实起服务走 AG-UI 对话链路）；
    回归 tenant-isolation 15/15、async-context 13/13、model-provider 11/11、weather 8/8。
  - 交付手册新增第 8 章「场景可插拔」，两份 `.env.example` 补 `SCENARIO` 配置说明。

- **租户级每日 Token 配额（套餐层）**：
  - 限额存租户注册表（`tenant.setTenantLimits`，`limits.dailyTokens`），
    检查直接 SUM 租户库 `model_usage` 当日总量——分库后天然按租户聚合，无需另建台账。
  - `/agui` 与 `/v1/chat/completions` 在用户配额之后追加租户总额闸门，
    超限 429（`scope:'tenant'` / OpenAI 错误码 `tenant_daily_token_quota_exceeded`）；
    默认租户无限额时零开销放行，保证零回归。
  - 管理接口 `PATCH /api/admin/tenants/:id/limits`（仅默认库 admin）。
  - 端到端测试 `test-tenant-quota.py` 15/15：设限→放行→种子超限→429→
    租户间隔离→默认租户零回归→解除恢复。

- **平台租户管理页 `/console/tenants`**（`TenantPanel.vue`）：
  - 租户列表、开通（支持邀请码）、停用/启用、邀请码轮换/清除、每日 token 限额设置。
  - 一次性邀请码明文用独立弹窗展示并提示立即复制（注册表只存 scrypt 哈希）。
  - 仅默认租户 admin 可见：路由 `meta.requiresPlatform` + 守卫按 `currentTenantId()`
    拦截，真权限在服务端 `requireDefaultTenant`。

### 修复

- **空 `DEEPSEEK_API_KEY` 的文档说法与实际行为相反**：`.env.example` 与 `setup.mjs`
  都写「留空服务可启动，只是聊天不可用」，但 `bootstrap.js` 的启动自检遇到空 Key
  直接 `process.exit(1)`，容器反复重启。一键安装实测踩到并等满 180 秒才报 unhealthy。
  现改为：安装脚本写 `.env` 前就拦住空 Key（网关无鉴权可用 `sk-gateway-local` 占位），
  验收循环检测容器 `exited/restarting` 立即失败，模板与向导文案同步纠正。

- **同日重打包会把演练现场的真实 `.env` 打进交付包**：包目录曾残留带
  `DEEPSEEK_API_KEY` / `ADMIN_PASSWORD` / `IMAGE_SIGN_SECRET` 的 `.env`，
  构建脚本只清 `docs/`、`templates/`，重跑时把它一并算进 `SHA256SUMS`，
  客户拿到后校验全绿却带着上一家的密钥。`build-offline-bundle.sh` 现显式清理
  `.env` / `.env.bak-*` / `INSTALL-REPORT.txt` / 临时 health 文件；
  一键脚本遇到「有 `.env` 但没有安装报告」也会提示核对是否为上游残留。

- **合同审查的反幻觉机制差点是假的**：`verifyEvidence` 原做「归一化后 includes 完全相等」，
  模型摘录句子时会补句号（原文为逗号），导致真证据被判为「无法在原文核实」而强制降为 0 分；
  而编造的证据同样匹配不上原文，得到的待遇一样（都记 0 分）——
  等于合规合同与编造证据拿到同样的分，机制等于失效。
  改为允许首尾标点差异（含省略号）、中间内容仍须逐字一致，同一份合同得分由 35 升至 75。
  教训：任何「模型输出 vs 原文比对」的反幻觉设计，都必须专门测「真证据但格式有微小差异」这一条；
  只测「假证据被拦住」会误以为机制有效（真证据被误杀时分数均匀偏低，不报错，测试全绿）。

- **备份漏掉租户数据**：`backup.js` 的 INCLUDE_DIRS 默认不含 `tenants/` 目录，
  `tenants.json` 注册表也不在归档里——此前多租户库丢失无法恢复，且恢复后所有租户
  「看起来没注册」会静默串号。现默认打包 `tenants/` + `tenants.json`（可被
  BACKUP_INCLUDE_DIRS 覆盖），实测归档含 `tenants/acme/app.db`。

### 新增（历史）

- **路由拆分：`/chat` 聊天主场景、`/console/*` 租户管理后台**：
  - 引入 `vue-router@4`（history 模式）。后端 `server/index.js` 已有 SPA fallback，
    `/console/members` 这类深链刷新不会 404，后端零改动。
  - 原 3036 行 `App.vue` 瘦身为壳（登录门 + 401 处理 + `<router-view>`）；
    聊天整体搬到 `views/ChatView.vue`，面板切换器只留「文档/候选人/记忆」+「控制台」入口。
  - `views/console/ConsoleLayout.vue` 左侧竖排导航 + 全宽内容区，
    `usage/keys/webhooks/account/members` 五个现有 Panel 组件原样复用为子路由组件。
  - `router.beforeEach` 做 admin 守卫（前端隐藏是体验，服务端 `requireAdmin` 才是真闸门）；
    `currentUser.role` 非 admin 访问 `/console/members` 弹回用量页。
  - 登录态 `authed` 提到 `api/auth.ts` 共享；聊天运行时状态由 `store/chat.ts` 的
    `setAuthResetHandler` 注册回调，壳在 401 时调用（管理页没注册也无害）。
    登出统一回 `/chat`，避免重新登录落在 `/console/members` 后被守卫弹回。
  - 验证：`npm run build` 通过；隔离实例实测五个路由、深链刷新、admin 守卫、
    面板打开时跳转、控制台登出与重新登录全绿，浏览器控制台零报错。
    `test-tenant-rbac.py` 18/18；`test-tenant-invite.py` 20/20（需 `TENANT_INVITE_REQUIRED=1` 实例）。

- **前端布局改版：聊天常驻 + 右侧可切换面板**（`App.vue` / `SidePanel.vue`）：
  - 原来 268px 左侧栏塞 8 个页签，页签溢出要横向滚、表格列被截断、按钮看不见。
    现在导航移到左上角的「面板切换器」，聊天区保持左侧全宽，点某个面板后
    从右侧展开 420px 面板（顶部有标题与「收起」），再点同一按钮收起。
  - `SidePanel` 接受 `activeTab` prop，隐藏内部 `t-tabs__nav`（避免两套导航），
    由外部切换时仍走原来的 `onTabChange` 刷新逻辑；窄屏（≤900px）改为右侧抽屉。
  - 用户表把「角色 + 操作」列放到前面，密钥表把「状态 + 操作」放前面，
    Webhook 表把「操作」放前面：面板一打开就能看到提权/吊销/删除按钮，无需横向滚动。
  - 验证：`npm run build` 通过；隔离实例实测切换器 8 个按钮、面板开/关、
    三张表表头与操作列均正常渲染。

- **多租户隔离 · 阶段 1（地基，不改变任何现有请求行为）**：目标是「加完这一层，老功能照常用」。
  - `tenant.js`：租户注册表（独立 `data/tenants.json`，原子写）+ 租户上下文。默认租户 `default`
    内置、不写进注册表；读不到上下文时一律落到它，库文件就是原来的 `PATHS.DB_FILE`。
  - `db.js` 改为**路由代理**：把原「建库 + 6 项迁移」收进 `initializeSchema(targetDb)`，
    导出 Proxy 按当前租户把 `prepare/exec` 转发到对应 `DatabaseSync`。业务侧 16 个文件、
    86 处 `db.prepare()` **一行未改**。`close()` 特判为关闭全部租户连接（保证各库 WAL checkpoint）。
  - **分库而非共享库加 `tenant_id`**：后者要在 28 个文件约 200 处 SQL 全部加过滤条件，
    漏一处就是数据串号；分库把隔离交给文件边界，业务 SQL 不用碰。新租户库首次访问时
    自动建目录、建表、跑同一套迁移（`user_version` 从 0 到 6），不会漏列。
  - **拒绝静默落空库**：未注册租户、已停用租户、非法 id（路径穿越）直接抛错，
    不允许拼错 id 就自动生成一个空库。
  - `runtime.js` 新增 `runWithContext(patch, fn)`：给脚本/测试新开 ALS 作用域
    （`setContext` 在无作用域时静默失效，会让隔离测试假通过）。
  - 验证：`server/test-tenant-isolation.cjs` 15/15 通过（默认库零变化、两租户互不可见、
    await/setTimeout 后仍是同一租户、作用域结束自动恢复、未注册/停用/路径穿越被拒）；
    `test-async-context.cjs` 13/13、`test-memory-hybrid.cjs` 34/34；
    隔离实例（独立端口+临时目录）`verify-auth.mjs` 31/31、`verify-all.sh` 鉴权通过。
  - **边界**：阶段 1 没有任何 HTTP 入口能切换租户，所有请求仍走默认库——这是零回归的
    结构保证。接 Host/header/API Key 解析、租户管理接口、文件与向量索引隔离是阶段 2，
    必须在隔离性测试全绿之后才做。

- **多租户隔离 · 阶段 2（HTTP 接入，默认路径仍零变化）**：
  - `tenant-resolve.js`：请求解析中间件，挂在 `attachRequestContext` 之后、`/api/auth` 之前
    ——登录和鉴权都在正确的库里查用户。租户来源：`X-Tenant-Id` 头，或 `TENANT_HOST_MODE=1`
    时的 Host 子域名（`acme.example.com`，保留 www/api/app 等前缀）。**不带任何标识 → 默认租户 →
    原 app.db**，现有前端/脚本行为逐字节不变。未注册 404 / 非法 id 400 / 停用 403，
    绝不静默落默认库（否则输错租户名会看到别家数据还以为是自己那份）。
  - `tenant-admin-routes.js`：`GET/POST /api/admin/tenants`、`PATCH /api/admin/tenants/:id/status`。
    三道闸门：requireAuth → requireAdmin → requireDefaultTenant，另要求 `authType='session'`。
    租户自己的 admin 无法管理平台租户表；默认库 token 带租户头会在租户库查不到（401）。
  - **补齐全库 schema**：`api_keys` / `webhooks` 原由各自模块在加载时建表，分库后租户库会缺。
    已收进 `db.js` 的 `initializeSchema()`，每个租户库建表齐全（`CREATE IF NOT EXISTS` 幂等）。
  - **向量索引暂不分库（有意的取舍）**：vectra 索引是模块级单例 + 全局串行写锁，按租户拆
    要改 10+ 处并给每个租户独立队列，风险远大于收益。现有 `getDocuments/searchVector` 全部
    按 `userId` 过滤，而分库后跨租户用户 ID 是不同 UUID——实测 A 上传的文档 B 和默认库都
    看不到，逻辑隔离已成立。物理分索引列为阶段 3 规模化项。
  - 验证：`server/test-tenant-http.py`（17 条：默认零变化/非法租户拒绝/两租户同名用户 ID 不同/
    跨租户 token 401/文档跨租户不可见/管理接口权限闸门）实测 17/17；隔离实例 `verify-auth.mjs`
    31/31；阶段 1 的 15 条 + `test-async-context` 13/13 + `test-memory-hybrid` 34/34 全绿。

- **多租户 · 阶段 3 入口（前端子域名识别，不加下拉框）**：用户访问 `acme.example.com`
  自动进 Acme 的库，界面上不出现租户选择——这是 SaaS 的标准形态。
  - `web/src/api/tenant.ts`：从 `location.hostname` 解析子域名（规则与后端 `tenant-resolve.js`
    对齐：保留 www/api/app/admin 等、长度 2–48、合法字符），解析不到返回 null。
    额外支持本地开发后缀 `acme.localhost` / `acme.localtest.me`（浏览器自动解析到 127.0.0.1，
    不用改 hosts）。**为什么前端也解析一遍**：本地走 Vite 代理时 `changeOrigin:true` 会把
    Host 改写成 127.0.0.1:3000，后端看不到子域名；前端显式注入 `X-Tenant-Id` 头不受代理影响，
    本地与生产行为一致。
  - `auth.ts`：`authHeaders()` 注入租户头，且放在 token 判断之前——登录/注册时还没有 token，
    但同样要在正确的库里查用户。`login`/`register` 改用 `authHeaders()`；所有面板经它自动带上。
    新增 `auth_tenant` 缓存键：租户切换时清掉旧 token，避免拿 A 的 token 去 B 的库查。
  - **修掉 IP 误判租户**：`127.0.0.1` 会被切成 `['127','0','0','1']`，首段 `127` 恰好合法，
    前后端都会误判成租户 127 → 404。两端都加了 IPv4/IPv6 字面量排除。
    前端解析单测 15/15；后端 `tenantFromHost` 实测 IP → null、子域名 → acme。
  - **生产打开 `TENANT_HOST_MODE=1` 后，Express 单端口托管前端时 Host 头直达后端**，
    此时前端注入的 header 与 Host 解析结果一致（header 优先），双保险。
  - 验证：隔离实例三种形态（header / Host 子域名 / 无标识默认）全部正确，
    acme 的两种入口登录得到同一 userId；跨租户 token 401、未注册租户 404；
    `verify-auth.mjs` 31/31 + `test-tenant-http.py` 17/17 + 前端 `npm run build` 通过。

- **多租户 · 租户内 RBAC**：分库后每个租户有独立 `users` 表和 `role` 列，
  `requireAdmin` / `/api/admin/users` / 停用/配额接口经 db 代理自动落到当前租户库，
  隔离是天然的——租户 A 的 admin 猜到租户 B 的用户 id 也查不到改不到（数据在另一个库文件）。
  唯一缺口是「租户库里怎么产生第一个 admin」：
  - 默认租户照旧由启动时 `ADMIN_USERNAME` 环境变量引导（见 index.js）。
  - 租户是运行时动态创建的，不可能每家配一个环境变量，所以采用 **first-user-wins**：
    `auth.js` 的 `/register` 在租户库用单条 `INSERT ... SELECT CASE WHEN (SELECT COUNT(*)
    FROM users)=0 THEN 'admin' ELSE 'user' END` **原子**判断——两个请求并发注册只有一个 admin。
    默认租户 `req.tenantId === 'default'` 走原 INSERT（不含 role），行为逐字节不变。
  - `account-routes.js` 新增 `PATCH /api/admin/users/:id/role`，管理员管理本租户成员角色。
    三道防自锁：不能改自己、不能把最后一个 admin 降权、role 白名单（user/admin）；
    沿用 `role==='admin' && authType==='session'` 口径，API Key 即使 admin 签发也无权管理。
  - 验证：`server/test-tenant-rbac.py`（18 条：默认零变化/首用户 admin/第二用户 user/
    提权降权/防自锁/角色白名单/跨租户 401/普通用户 403/租户 admin 不能碰平台租户表/
    停用成员），实测 18/18；`verify-auth.mjs` 31/31、`test-tenant-http.py` 17/17、
    阶段 1 的 15/15 全绿。

- **多租户上线最后一公里（域名白名单 + 邀请码防抢注）**：
  - `tenant-resolve.js` 新增 `TENANT_BASE_DOMAIN`：生产设置后只接受 `*.yourdomain.com`
    形式的 Host 子域名，且只允许一级子域名；`acme.evil.com` / `foo.acme.example.com` 一律不解析。
    不设时保持原有「任意域名第一段」行为，本地开发与既有测试零回归。
    `describeTenantMode()` 同时进启动日志和 `/api/health.tenantMode`，上线后一眼确认开关是否真的生效；
    生产开了 Host 模式但没设白名单会打显式告警。
  - **邀请码防 first-user-wins 被抢注**：租户是「第一个注册的人当 admin」，公网环境谁先注册谁就是
    老板，光有分库不够。`tenant.js` 新增邀请码 scrypt 哈希存储、恒定时间校验、轮换/清除；
    `publicTenant()` 对外只暴露 `hasInvite`，列表与管理接口都拿不到哈希。
    `POST /api/admin/tenants` 可显式传 `inviteCode`；设 `TENANT_INVITE_REQUIRED=1` 时自动生成一个
    随机码（默认关闭，保持原有开放注册行为）。明文只在创建/轮换响应里出现一次。
    `PATCH /api/admin/tenants/:id/invite` 换码或传空清除。
  - `auth.js` 注册时对设了邀请码的租户强制校验（支持 body `inviteCode` / header `X-Tenant-Invite`），
    不带码和带错码都返回同一句 `403 inviteRequired:true`，不泄露哪一半猜对；
    同 IP+租户连续猜错 10 次/10 分钟返回 429。默认租户完全不走这条闸门。
  - 验证：`server/test-tenant-invite.py` 20/20（无码/错码拒绝、正确码首用户 admin、
    轮换后旧码失效、清除后开放、自动发码、爆破 429、默认租户零回归）；
    `TENANT_BASE_DOMAIN=example.com` 实测 `acme.example.com → acme 租户 admin`、
    `acme.evil.com → 默认租户 user`；回归 `test-tenant-http.py` 17/17、
    `test-tenant-rbac.py` 18/18、`test-tenant-isolation.cjs` 15/15、`verify-auth.mjs` 31/31 全绿。
  - 边界：邀请码防抢注，不等于域名所有权证明；生产开通流程仍需人工核验客户对域名的控制权。

- **知识库文档批量上传 `/api/upload-docs`**：
原 `/api/upload-doc` 只收单文件（`upload.single`），
  资料多时只能一个个传。新增批量端点：`batchUpload.array('files', 20)` 一次收多个（单文件仍 20MB、
  单次最多 20 个），前端 `DocPanel.vue` 上传控件加 `multiple` 并展示逐文件成功/失败报告。
  - **部分成功语义**：逐文件串行 `await` 调共享函数 `ingestOneDocument()`（解析→脱敏→切块→
    同名决策→删旧插新→登记候选人→审计），单个文件失败只记进该文件的 `results` 项，
    不影响其余文件；失败的落盘原件立即清理，不留孤儿。返回 `{total,succeeded,failed,results}`。
  - **为什么串行不并发**：一次批量十几篇、每篇几十块，并发会同时打满 embedding worker 池和
    向量库串行写队列，反而更慢还可能踩 SQLite 锁；串行还顺带保证了同批次内同名文件的
    `resolveDocName()` 能看到前一份刚入库的文档，正确加序号。
  - **抽出共享函数**：`ingestOneDocument()` + `parseDocBiz()` 供单文件/批量两条路径复用，
    避免两处解析逻辑漂移；`/api/upload-doc` 的响应字段保持不变（向后兼容）。
  - **multer 整批拒绝的兜底**：`fileFilter` 对 array 是整批拒绝，已落盘文件进不了路由
    try/catch，包装中间件 `uploadDocsFiles` 在错误回调里清 `req.files`；超限 413、超数 400。
  - 顺带把 `MAX_FILE_SIZE` 那行"上限 10MB"的过时注释改成 20MB（代码一直是 20MB）。
  - 集成测试 `server/test-batch-upload.py`（需先起服务，11 条：正常批量/部分失败/格式拒绝/
    超限/孤儿清理/单文件兼容/覆盖幂等），实测 11/11 通过；前端 `vue-tsc && vite build` 通过。

- **前端租户内 RBAC 管理页**：`AdminPanel.vue` 原有用户列表、角色标签、用量与停用按钮，
  这次补齐最关键的「提权 / 降权」操作——通过 `PATCH /api/admin/users/:id/role` 改角色，
  二次确认后重拉列表，状态以服务端为准。
  - 前端先算 `adminCount` 并禁掉「最后一名管理员的降权」和「改自己」两个按钮，
    与服务端三道防自锁口径一致；真权限仍由后端 requireAdmin + role 白名单把关，
    隐藏按钮只是体验优化，不是安全边界。
  - 页头显示「当前租户：xxx · 管理员 N 人」，明确分库方案下管理范围是当前租户，
    不是全平台。平台级租户管理仍只在默认库 admin 的 `/api/admin/tenants`。
  - 验证：`npm run build`（`vue-tsc -b && vite build`）通过；后端角色接口由
    `test-tenant-rbac.py` 18/18 覆盖。

### 修复

- **管理页表格整片空白，提权/降权按钮根本没渲染**：`AdminPanel.vue` 用了
  `<t-table><t-column ...>`（Element Plus 写法），但 TDesign 表格只认 `columns` 属性，
  于是表头为空、行高为 0——接口数据拉回来了，界面上看不到任何按钮。
  - 三张表改成 `:columns="..."` + 字符串插槽名（`#roleCell` / `#opCell` 等）；
    用户表用户名列 `fixed: 'left'`，角色列紧挨操作列，让 268px 侧栏滚到最右时
    "用户名 + 角色 + 提权按钮"能同屏。
  - 实测：点击 bob 的「提权」→ 弹二次确认 → 确定后角色标签变红「管理员」、
    按钮变「降权」、管理员计数 1→2、顶部出现"已提权为管理员"提示。
    `npm run build` 通过。
  - 同批修复：`KeyPanel.vue`、`WebhookPanel.vue` 的同类 `<t-column>` 误用也一并改掉，
    两张表的「吊销 / 删除」按钮恢复渲染。

- **记忆混合检索测试误判成 bm25-only（34 条里 1 条假失败）**：`test-memory-hybrid.cjs`
  为隔离数据库设了 `APP_DATA_DIR`，触发 `paths.js` 的 UNIFIED 布局后，
  `embedding-local` 把模型缓存探测指到临时空目录 → `hasLocalModel()` 误判为 false
  → 退化成 bm25-only，于是第 6 节"纯向量结果无 bm25Rank"这条断言失效，
  更隐蔽的是"向量 + RRF 混合检索"这条主线其实根本没被测到。
  - 测试顶部在设 `APP_DATA_DIR` **之前**先记下 transformers.js 的默认缓存目录并写入
    `TRANSFORMERS_CACHE`（探测口径与 `Dockerfile.offline` 一致，都优先认这个变量），
    让本机有模型时真正跑 vector 模式；同时把降级断言改成**模式感知**
    （vector 才断言"无 bm25Rank"，bm25-only 则断言"关 BM25 仍返回 BM25 结果"），
    无模型的 CI 环境也能通过。现 34/34 全绿，混合检索主线被完整覆盖。
  - 注意：这是**测试环境的探测问题**，不是检索逻辑或生产部署的 bug——生产离线镜像
    `Dockerfile.offline` 已显式设 `TRANSFORMERS_CACHE=/app/model-cache`，优先级高于
    `APP_DATA_DIR`，能正确命中内置模型进入 vector 模式。

- **工具调用失败不再"卡一下"**：`getWeather` 原来是内联实现，单次 8 秒硬超时，且失败抛的是
  undici 原始英文错误（`The operation was aborted due to timeout`）。长跑进程里复用到的坏连接
  会一直挂到超时（实测日志：一轮 `POST /agui` 23.2 秒，两个 `getWeather` 都 abort，而同一台
  机器新开进程直连 open-meteo 只要 ~0.9 秒），模型看到英文错误还会再试一次、再等 8 秒。
  - 抽出 `server/weather.js`：时间预算切成 **两次 3.5 秒**——首次超时会销毁坏 socket，
    第二次走新连接通常立刻成功（实测北京那次 6.1 秒返回，正是"首超时 + 重试成功"）；
    最坏耗时 8 秒 → 7 秒，正常链路仍是 ~1.8 秒。
  - 失败文案改成中文并**明确要求模型不要再调用** `getWeather`，直接把降级结论给用户，
    省掉一整轮无谓的模型重试（原来那轮要再多 8 秒 + 一次模型往返）。
  - 并发去重：模型一轮里发两个完全相同的 `getWeather` 调用（实测出现过）时共享同一个
    in-flight promise，只打一次外部接口；成功结果再缓存 5 分钟，重复追问直接命中。
  - **禁用连接复用（治本）**：给本模块所有请求配 keepAliveTimeout≈0 的 undici Agent（`dispatcher`
    参数），响应一到 socket 就关闭，连接池里永远没有闲置连接——"复用到对端已悄悄关掉的坏连接"
    从源头消失，重试降级为纯兜底。代价是每次多一次 TCP+TLS 握手（~50~80ms，相对 3.5 秒预算可忽略）。
  - 阶段播报（治"卡"的感知）：`weatherReport` 新增 `onStage` 回调，每次尝试前播报
    「正在查询「××」的天气…/上一次请求失败，正在重试…」；服务端经 hooks.onToolProgress 转成
    AG-UI 自定义事件 `tool_progress` 下发，前端工具卡片在 running 状态下显示品牌色呼吸的
    进度行——用户看到的是"在干活"而不是"卡死了"。
  - 慢请求埋点：外部请求耗时超 2 秒打 `[weather] 慢请求` warning，下次连接层出问题
    日志里直接有证据，不用等用户截图。
  - 新增 `server/test-weather.cjs`（8 个用例：成功 / 首次超时后重试成功 / 连续失败 /
    并发去重 / 查不到城市 / 缓存命中 / 阶段播报 / keep-alive 用本地服务器实测"用完即关、
    池中无闲置 socket"），全部不联网或只连本地；`npm run test:weather`。

- **图片不再被挂到"当前这句话"上**：原来 `prepareChatStream` 取的是整个会话的图片池
  （`getSessionImages(sessionId)`），再全量拼到最后一条 user 消息；后果是用户几天前传过一张图，
  之后每一句提问都会被模型当成"这条消息带图"，模型于是每轮先声明"图与问题无关"，
  且 `hasImages` 恒为真，模型被永久钉在视觉模型上。
  - `aguiToChatMessages(messages, resolveImage)` 改为按"哪条消息传的图就挂回哪条"就地挂载，
    并按 `fileId` 去重；取不到 base64（图已被 30 天清理）时静默跳过，不让整轮请求失败。
  - 回填顺序修正：`hydrateSessionImages` 必须先于历史还原，否则服务重启后首个请求取不到图。
  - 新增 `countImageParts` / `planImageMount`：模型选择与日志口径改为"本轮实际挂了几张"，
    不再按"会话里存了几张"；`attachImagesToLastUserMessage` 降级为纯兜底——只有裁剪把带图
    那条消息整条删掉时，才把最近一张补挂回去（附一行说明，避免模型误解为本轮附件）。
  - 附件清单提示词同步改口：「图片挂在其上传的那条消息上，无关时不要提及」。
- **不再对"历史里的旧图"弹"已切换视觉模型"**：`hasImages` 决定模型、`countLastUserImages`
  决定提示，两者分开。历史消息里躺着图时模型仍必须走视觉（否则看不见图），但那不是
  "用户这轮上传了图片"，原样提示会让用户以为系统搞错了。
- **兜底挂图加闸**：`planImageMount` 新增 `allowFallback`，只有 `trimMessages` 真的裁剪过
  才允许把会话里的旧图补回最后一条 user。没裁剪却找不到图，说明这轮本来就没有图——
  原逻辑会把旧图硬塞回来，导致每轮都被判成视觉任务、每轮都弹切换提示。
- **计划面板改为消息内嵌**：原先 `PlanPanel` 是整块挂在消息列表外/顶部的常驻卡片，看起来像
  全局横幅——用户反馈"三步计划为什么一直在聊天列表最上面，不跟当前对话放一起"。现在计划挂到
  **发起 `planSteps` 调用的那条 AI 回复内部**（工具步骤卡片上方），一份计划对应一条消息，
  往下读别的消息时跟着滚走；同一会话里做过多次计划，也只会在各自那一轮出现。
  - 归属识别：`planSteps` 工具调用本身就在引擎消息的 `toolcall` 块里，所以记住"哪个
    `toolCallId` 对应当前 `agentState.plan`"，渲染时按步骤反查。**不记消息 id**——只有工具
    调用、没有正文的 AI 消息会被合并到下一条（保持单气泡），消息 id 会消失，而 `toolCallId` 跟着步骤走。
  - 时序：`/plan` 可能在 `TOOL_CALL_*` 之后才到，也可能早于引擎把消息同步给 Vue（同步走
    `queueMicrotask`）。所以 `syncPlanOwner()` 只做"能落定就落定"，落不定由渲染时的
    `resolvePlanOwner()` 懒解析兜底，不依赖任何事件顺序。
  - 失效回退：切会话 / 重放 / 刷新都会换一批消息，记录的 id 可能已不存在 → 回退到"最近一次
    `planSteps` 调用"。因此刷新恢复、历史会话恢复都不需要额外持久化归属关系。
  - `PlanPanel` 增加可选 `plan` prop（不传仍读 `agentState.plan`，保留"对话之外也能看计划"
    的用法）；`isPlanState` 类型守卫上移到 `store/chat.ts` 供两处共用；`ChatMessage` 新增
    `plan` 字段并随展示快照持久化（写入时深拷贝，避免存了 `agentState` 的响应式引用后跟着 delta 漂移）。

- **Node 运行时能力补强：异步请求上下文 + embedding worker 线程**：
  评估"简历写熟悉 Node 能不能扛住追问"时发现两个真实短板：① 业务代码里"当前是谁"
  全靠层层传参，深层函数（记忆判定 → 向量检索）拿 userId 必须一路传下去，漏传不报错、
  直接导致 A 用户读到 B 用户的记忆；② 本地 embedding 推理是**同步阻塞**的，
  一次文档入库会把整个进程堵住 0.2~0.8 秒，期间所有并发请求一起卡。
  - **异步上下文（`runtime.js` + `auth.js`）**：`runtime.js` 原本就有 AsyncLocalStorage，
    但只挂了 `requestId`（给日志打标）。现在扩展成完整上下文，新增
    `getContext()` / `getUserId()` / `setContext(patch)`。`auth.js` 的 `requireAuth`
    在两条凭证分支确定身份后各调一次 `publishIdentity(req.user)` 发布身份。
    **关键设计**：`setContext` 是**修改同一个 store 对象**而不是重新 `run()` 新 store——
    ALS 的 store 在作用域内是同一引用，改属性后所有后续异步调用立即看到新值；
    若每次新开 store，已在飞的异步任务仍指向旧 store，会产生"身份改了但旧任务读到旧身份"的竞态。
  - **embedding worker（`embedding-pool.js` + `embedding-worker.js`）**：
    新增 worker 线程池，主线程只收发消息、推理在 worker 里跑。
    **实测依据**（新增 `eval/probe-embedding-blocking.cjs`）：event loop lag 基线 3ms；
    单条推理 5ms 无感；50 段批量 219ms → lag 峰值 209ms；200 段批量 820ms → lag 峰值 810ms。
    改造后 100 段批量 374ms，**lag 峰值 1ms**。
    **降级是必须的**：worker 不可用时自动退回主线程同步推理（慢一点但功能正常），
    连续失败 3 次后永久关闭 worker 通道，避免"启动就崩→重启→又崩"的无限循环。
    **worker 与主线程的向量必须逐位一致**：两条路径用完全相同的调用方式，
    测试里用严格相等断言——若两边算法有细微差别，同一内容会得到两个向量，检索结果会飘。
  - **踩坑：worker 会阻止进程退出**。主线程只要挂了 `worker.on('message')`，
    就会建立活跃的 MessagePort 持有事件循环，**`worker.unref()` 抵消不掉**
    （实测：unref + 无 message listener → 能退出；unref + 有 listener → 永远不退出）。
    后果是 CLI 工具与测试脚本跑完挂住、CI 一直等到超时。
    **解法：worker 空闲自毁**——任务结束后启动空闲定时器，到期自己退出，主线程按需重建。
    空闲时长自适应：干过 3 个以上任务给 5 分钟（高频服务几乎不重建），
    一直闲着的给 30 秒（短命脚本能尽快退出）。
    配置项 `EMBEDDING_IDLE_MS` / `EMBEDDING_BUSY_IDLE_MS`。
  - **可观测**：`GET /api/health` 新增 `embedding` 字段（worker 存活、挂起任务数、
    连续失败次数、是否已永久降级、最后错误）；`embedding-pool` 注册 `beforeExit` 回收 worker；
    `runtime.js` 优雅关闭时也调 `terminate()`（worker 持有模型内存，不回收等于留给 OS 慢慢回收）。
  - **新增测试**：`test-async-context.cjs` 13 条（含"4 个并发请求身份全程不串号"这条
    数据越权防线）、`test-embedding-worker.cjs` 13 条。变异测试验证有效性：
    把 worker 调用换成直接走降级，测试立刻从 13/13 变成 10/13（lag 断言 1ms → 386ms）。

- **记忆容量淘汰接进生产链路（并修掉一个真实的索引损坏 bug）**：
  上一轮把记忆系统对齐到 Mem0 的能力时，`evictMemories`（按重要性淘汰）和
  `pruneSuperseded`（清理软取代历史）只写在了存储层并有测试覆盖，但**生产链路没调用**——
  `index.js` 压根没 import 这两个函数。结果是记忆数超过 `MEMORY_CAP=50` 上限时不会自动淘汰，
  低价值记忆会一直堆积。接进生产时顺带挖出一个更严重的问题。
  - **索引文件会被并发写坏（已复现）**：vectra 的 `LocalIndex` 没有任何并发保护——
    写盘用的是 `fs.writeFile`（不是"写临时文件 + rename"的原子替换），
    且它用实例字段 `this._update` 表示"当前正在进行的更新"，而 `endUpdate()` 会把这个字段清空。
    两个写操作重叠时：① 两次 `writeFile` 交错 → `index.json` 内容混杂 →
    `JSON.parse` 直接抛 `Unexpected non-whitespace character after JSON`，索引文件损坏；
    ② 一个写操作清空 `_update` 后另一个继续操作 → `TypeError`。
    实测就是在"批量删除被淘汰记忆"这一步当场复现的（`Promise.all` 并发删除）。
    损坏的索引会形成死锁：检索一直失败，而 `reconcileIndex` 也要读索引，读不了就补建不了。
  - **修复：`memory-vector.js` 加进程内串行队列**，同一索引实例上的所有操作（读写都算）排队执行。
    读也排队是因为 `loadIndexData()` 在内存无数据时会去读 `index.json`，
    而写操作此刻可能正写到一半，读到半截文件就是解析失败。
    embedding 计算（真正耗时的那部分）放在锁外，不占队列。
    批量删除改用 vectra 的 `deleteItems(ids)`：一次 `beginUpdate/endUpdate`、一次写盘，
    而不是逐条 `deleteItem` 每条写一次盘。
  - **索引损坏自愈**：索引是缓存、SQLite 才是事实来源，所以"索引坏了"完全可以自动修。
    `ensureIndexHealthy()` 检测到解析失败就删目录重建，避免"越修越坏"的死锁。
    注意区分"索引还不存在"（正常新建流程）和"索引损坏"（真故障）——
    `listItems()` 在目录不存在时抛的是 `Index does not exist`，当成损坏会导致每次启动都误报一次。
  - **自愈次数变成可观测指标**：`getMemoryIndexStats()` 返回 `rebuildCount`，
    `GET /api/memory` 也带上这个字段。它增长的唯一原因是索引文件被写坏过，
    正常情况下长期为 0。这是防"自愈把病因藏起来"的设计——
    自愈让功能恢复了，但如果不计数，并发 bug 就会表现成一条永远绿的测试。
  - **变异测试验证过用例有效性**：把队列改成 `fn()` 直接执行（等价于没有队列），
    端到端用例立刻报 `自愈次数 1` 且日志出现 JSON 解析错误；改回队列则 36/36 通过。
    这条测试在第一次写的时候是**假绿**的——只断言"索引还能读"，
    而自愈机制把损坏重建掉了，表面一切正常，所以断言必须落在 `rebuildCount` 上。
  - **淘汰要保护刚写入的记忆**：淘汰挂在写入路径上，如果不加保护会出现
    "用户刚说记住 X，X 因为 importance 低被同一次写入触发的淘汰立刻删掉"。
    `evictMemories(userId, cap, protectIds)` 新增保护参数：被保护的记忆挤掉的是别的低分记忆的名额，
    自己不会被删。语义是"至少活过这一次写入"，之后照常参与淘汰。
  - **淘汰必须同步清向量索引**：否则检索会召回一条库里已经不存在的记忆，
    LLM 判定拿到这种"查无实据"的候选，可能据此误判成 `NOOP` 把本该写入的新事实吞掉。
    这条有专门的端到端用例锁住（"被淘汰的记忆检索不到"）。
  - **软取代历史清理也接进生产**：软取代保证历史不丢，但历史会无限增长；
    `pruneSuperseded(userId, keep=20)` 只保留最近 20 条，既能回溯又不挤占有效容量。
  - **"什么时候该调 reindex"交给系统判断**：`GET /api/memory` 现在会做索引体检，
    比对「SQLite 有效记忆数」和「向量索引条数」，不一致就返回 `indexOutOfSync: true`，
    前端「记忆」页显示告警并给一个「重建索引」按钮。
    典型触发场景：① 记忆功能上线前写入的存量记忆（那时还没有独立索引目录）；
    ② 换机器部署 / 备份只带了 `.db` 没带 `vector-index` 目录；③ 手工删过索引目录。
    平时不需要手动调——新增、删除、被取代的记忆都会自动同步索引。
  - 测试：存储层 59 → **68 条**（新增 7c/7d 两组覆盖保护机制与对照组），
    端到端 26 → **36 条**（新增第 10 组"淘汰同步清索引"、第 11 组"并发回归"）。

### 新增

- **记忆检索升级为 BM25 + 向量混合 + RRF 融合**：纯向量对"工号 A10086""合同编号 HT-2026-001"
  这类精确标识符召回不到（向量会把编号糊掉），BM25 的高 idf 罕见 token 正好兜底。
  - `memory-vector.js` 建**记忆专用 BM25 倒排**：数据源取 SQLite 有效记忆，缓存按 userId 分隔，
    写/删/取代/淘汰/对账后统一 `invalidateMemoryBm25()`；只复用无状态 `tokenize`（中文 bigram）。
    统计表与文档索引物理隔离，避免记忆短句（"用户""叫"）污染知识库 df/idf——这是不报错的静默失效。
  - `searchMemories` 第 4 参 `{useBm25}` 接收意图路由结果；融合用 RRF（K=60）按名次累加，
    分数按理论满分归一到 0~1，保留 `denseRank / bm25Rank` 供排查，`memory-context` 的
    `score × decay` 重排逻辑无需改动。向量索引损坏自愈后那一路为空，BM25 仍能召回。
  - `memory-context.js` 加 **query 意图路由**：query 含数字/英文标识符（≥3 位，允许 `- _ .`）
    才开 BM25，纯中文问句只走向量，避免约 50 条短句语料上 BM25 噪声挤掉相关记忆。
  - 开关：`MEMORY_HYBRID_SEARCH=0` 全关回滚；`MEMORY_BM25_ROUTE=0/1/2` = 关/按意图(默认)/全开。
- **自动事实抽取接入生产（`extractFacts` 从"写了没调用"变成真正生效）**：原来记忆完全依赖模型
  主动调 `remember`，用户没明确说"记住"透露的偏好就丢了。
  - 新增 `memory-auto.js`：一轮对话收尾后 fire-and-forget 调 `extractFacts`，逐条走判定后写库，
    不阻塞 SSE 响应；用户消息少于 4 字的寒暄轮次直接跳过，不浪费一次 LLM。
  - 抽出 `memory-write.js` 统一写入链路（精确去重→向量粗筛→LLM 判定→落库/软取代→补向量→容量维护），
    `remember` 工具与自动抽取共用同一函数，避免两处逻辑分叉。
  - **同批次去重**：extractFacts 一次抽出的多条事实通过 `extraCandidates` 让后一条判定看见前一条。
    真实 LLM 实测：不传时"偏好简洁"和"不喜欢表格希望简洁"会各自判 ADD 同时入库，传了之后不再重复。
  - 冲突照样软取代：实测"希望用表格"→"以后简洁别用表格"，旧记忆打 `superseded_by` 停止注入，历史保留。
  - 开关：`MEMORY_AUTO_EXTRACT=0` 回到旧行为（只靠模型主动记）。
- **多步骤计划（`planSteps`）**：模型可把复杂任务拆成 2~6 步，进度通过共享状态
  `STATE_DELTA` 的 `replace /plan` 整数组下发给前端，界面顶部渲染成时间轴。
  - 服务端新增 `planSteps`（声明计划）与 `getWeather`（真实 HTTP，open-meteo）两个工具，
    以及 `buildPlan` / `advancePlan` / `settlePlan` 三个纯函数负责计划生命周期。
  - 进度由**工具执行完成**这一客观事件驱动，不依赖模型反复上报，模型无法自行篡改进度；
    声明了 `tool` 的步骤只有同名工具执行完才推进，避免 `renderChart` 这类旁支工具把流程带乱。
  - 前端新增 `web/src/components/PlanPanel.vue`，自身订阅 `agentState.plan`（不接收 props），
    演示了"在对话组件之外读取实时状态"；五态渲染 pending / running / done / failed / skipped。
  - 收尾规则按步骤性质区分：声明了 `tool` 却没执行 → `skipped`；纯写作步骤 → 本轮产出过
    正文即 `done`。实测「杭州三日游」全流程 3/3 步正确收敛。
- **生成式 UI（受控档 / L1）**：新增 `renderChart` 工具，模型把数据作为工具参数下发，
  前端 `web/src/ui/` 校验后渲染 `BarChart.vue`。未注册组件一律不渲染，props 校验失败降级成
  "原因 + 原始入参"，并留有 `setUiIssueSink` 埋点出口。校验层零框架依赖，可脱离浏览器单测。

- **评测体系补齐为六层（离线一键回归）**：原来只有 RAG 检索层一套 golden set；本轮把业务逻辑
  也纳入评测，回答"改完有没有弄坏老功能"。
  - 新增 `server/eval/behavior-golden.json`（32 条确定性用例：图片挂载 10 + 计划状态机 9 +
    记忆衰减 6 + 记忆分层 7）与 `server/eval/run-behavior.js`（声明式 expect 断言，失败打印
    具体路径与实际值，落 `results/behavior-<tag>.json`）。用例覆盖本轮全部坑：历史图误挂、
    纯文本误判视觉、`planSteps` 自引用、旁支工具乱推进、有正文被判 skipped、兜底挂错图、
    衰减档位写错、核心记忆判定错误等。
  - 把 `buildPlan` / `advancePlan` / `settlePlan` 从 `index.js` 抽到 `server/plan-core.js`
    （纯函数，行为不变）：`index.js` 与评测脚本共用同一份，保证"跑的代码"和"测的代码"不漂移。
  - 新增统一入口 `server/eval/eval-all.js`：串起①行为 Golden Set ②天气降级 ③记忆存储层
    ④RAG 检索 ⑤UI spec ⑥记忆端到端六层，任一层失败整体退出码 1。`npm run eval:all` 全跑，
    `npm run eval:quick` 只跑业务逻辑层①②③（秒级反馈）。新增脚本 `eval:behavior` / `eval:all` /
    `eval:quick` / `test:memory` / `test:memory-e2e`。
  - 六层实测：行为 32/32、天气 8/8、记忆存储层 59/59、检索 hit@3 95% / MRR 0.850、spec 18/18、
    记忆端到端 26/26，`eval:all` 6/6 全通过。

- **跨会话长期记忆重构（v6）**：从 75 行的"精确匹配 + 全量注入"扩成具备 Mem0 类能力的四模块体系，
  SQLite 仍是唯一事实来源，向量索引是可重建的缓存。
  - `memory-store.js` 重写：新增 `superseded_by`（软取代）、`importance`（重要性 0-100）、
    `last_used_at` / `access_count`（时效衰减的数据来源）、`category`（分层注入依据）。
    淘汰从"最旧先出"改为"importance 优先、同分才按衰减"——原来的纯时间淘汰会让
    「用户对花生过敏」被「用户今天想喝咖啡」挤掉。
  - `memory-vector.js` 新增：记忆专用 vectra 索引，**与知识库索引物理隔离**
    （`PATHS.MEMORY_INDEX_DIR`）。原因是知识库走 BM25，记忆写进同一索引会抬高
    "用户""叫""小明"等词的 df/idf，压低文档片段的关键词打分——不报错但检索质量下降且极难归因。
  - `memory-judge.js` 新增：一次 LLM 调用同时产出 ADD / UPDATE / NOOP、规范化内容、
    重要性与分类。判定失败一律**保守降级**（按原精确匹配逻辑写入，不取代不打分）——
    记忆写不进去是小问题，把已有记忆搞坏是大问题。
  - `memory-context.js` 新增：注入策略改为「核心记忆（identity / constraint / importance ≥ 80）
    无条件全量注入 + 一般记忆按当前问题向量检索 top-8」，重排公式是「向量相关度 × 衰减系数」；
    检索失败降级为"按加权分取前 N 条"，保证身份与硬约束永远不丢。
  - **实测推翻了"纯向量阈值做语义去重"**：`npm run eval:probe-memory` 用项目自己的
    `bge-small-zh-v1.5` 测得三组分数区间交叠（真同义 0.6692~0.9209 / 不同事实 0.6598~0.8189 /
    主题相近但事实相反 0.8090~0.9322），**不存在可行阈值**——「周一开会」↔「周五开会」= 0.9264
    比真同义对 0.9209 还高。所以流程必须是「向量粗筛 → LLM 判定」，这也解释了 Mem0 两步法的必然性。
  - `remember` 工具接入新链路：精确去重快路径 → 向量粗筛 → LLM 判定 → 落库 → 补向量索引；
    UPDATE 走 ADD-only 软取代（旧记忆打标记、不再注入但保留历史可回溯），
    正确性从"依赖模型自觉先 forget"变成"由数据层保证"。
  - `forget` 工具新增 `id` 入参；注入的记忆每条带 `[id=N]`，模型可直接按 id 删，
    解决"必须逐字复述原文才能删掉"这个实际不可操作的缺口。
  - 注入的记忆会打 `last_used_at` / `access_count` 盖章——这是衰减系数的唯一数据来源，
    不盖章的话"最近用过"永远是 0，衰减退化成"最近创建的"。
  - `GET /api/memory` 改为只返回有效记忆；新增 `POST /api/memory/reindex` 补建存量记忆的向量。
  - `prepareChatStream` 保持**同步**不变（await 掉 `streamText` 会让流式失效），
    异步的记忆检索拆到 `memory-context.js`，由路由层先 await 出结果再作为参数传入。
  - 数据库迁移到 v6（`user_memory` 加 7 个字段），向后兼容历史数据。
  - 实测：`test-memory.cjs` 59/59、`test-memory-e2e.cjs` 26/26、`test-memory-judge.mjs` 14/14
    （真实调 DeepSeek 验证 ADD/UPDATE/NOOP 判定准确）。

- **新增跨编辑器可复用的开发 skill（`add-tool`）**：把"给项目加一个工具"的五步流程固化成
  `SKILL.md`，让 AI 编程助手按同一套规范执行，避免漏 UI 联动/测试/文档/重启生效等步骤。
  - `.workbuddy/skills/add-tool/SKILL.md` 为唯一事实源，遵循 Agent Skills 规范（YAML
    frontmatter + Markdown 指令），内容含三类工具的区分、`description`/`inputSchema` 的正确写法、
    三个"改了不报错但静默失效"的雷区、验收清单。
  - 新增 `scripts/sync-skills.sh` 一键同步到 `.trae/skills/`（Trae 编辑器的发现目录不同），
    用 `rsync --delete` 保证两端一致、无 rsync 时退化成 `cp`；脚本幂等，已实测两端内容一致。
  - skill 属开发期元信息，不参与运行时、不影响 3000 端口；后端仍按既有流程改动重启生效。

### 变更

- **AG-UI 正文改为标准三连**：`TEXT_MESSAGE_CHUNK` → `TEXT_MESSAGE_START` + `TEXT_MESSAGE_CONTENT` × N + `TEXT_MESSAGE_END`。
  原因：CHUNK 是官方简写事件，但需要客户端实现展开逻辑；且「CHUNK + 显式 END」经官方
  `@ag-ui/client` 的 `transformChunks` 展开会产出**两个** `TEXT_MESSAGE_END`，严格的第三方客户端
  会当成重复收尾。改成三连后，服务端发出的流与客户端展开结果完全一致（实测事件序列零差异），
  协议层不再依赖任何前端库的展开实现，换框架 / 接第三方客户端 / 作为开放接口对外都直接可用。
  同步更新 `server/test-agui-protocol.mjs` 断言（新增「不再下发 CHUNK」「START/END 数量配对」
  「分片可归属到已 START 的消息」三项）与 `PROJECT-MAP.md` 用例说明。

## [1.0.0] - 2026-11-13

首个对外私有化交付准备版本，汇总第一阶段「能装」与第二阶段「去 demo 痕迹 / 能签」
的已完成工作，并补齐对外交付所需的法律、版本、品牌与运维文档。

### 新增

- **第一阶段「能装」**
  - 会话附件持久化：新增 `session_files` 表与 `uploads/session-files` 目录，
    会话中的附件在服务重启后不再丢失。
  - 版本化数据库迁移：使用 `PRAGMA user_version` 管理 schema 变更（当前为 v5）。
  - 整卷备份与恢复演练：将 `app.db` 与 `images/`、`uploads/`、`vector-index/`
    打包为 `tar.gz`，并完成恢复演练；备份产出成对的 `.db` 与 `.tar.gz`。
  - 离线 embedding 模型预下载脚本（`scripts/prefetch-model.mjs`）与
    `Dockerfile.offline`，支持无外网环境部署。
  - `deploy/docker-compose.yml` 与 `deploy/.env.example` 部署编排与配置模板。
  - `scripts/setup.mjs` 初始化向导。
  - 离线安装包构建脚本（`scripts/build-offline-bundle.sh`），
    含 `--platform linux/amd64` 架构对齐与 `BUILD-INFO.txt` 构建信息。
- **第二阶段第一包「去 demo 痕迹」**
  - 新增 `deploy/mcp.example.json` 作为随文档交付的 MCP 配置模板。
- **第二阶段第二包「能签」**
  - 运行时品牌配置：新增 `server/branding.js` 与公开端点 `GET /api/branding`，
    前端新增 `web/src/config/branding.ts`；产品名、Logo、登录页文案、协议链接、
    行业术语字典与「候选人」页签开关全部来自数据卷 `branding.json`，
    **同一份镜像换客户无需重新构建**。
  - 轻量许可校验：新增 `server/license.js` 与 `scripts/gen-license.mjs`，
    支持客户名 / 版本 / 坐席 / 到期日 / HMAC 签名校验，登录页显示脱敏授权状态；
    **默认只提示、不阻断**，仅 `LICENSE_ENFORCE=1` 时到期或超额才拒绝新登录。
  - 品牌与许可模板：`deploy/branding.example.json`、`deploy/license.example.json`；
    `deploy/.env.example` 补 `BRANDING_FILE` / `LICENSE_FILE` / `LICENSE_SIGN_SECRET` /
    `LICENSE_ENFORCE` 说明；根 `package.json` 新增 `license:generate`。
  - 法律与合规：`docs/legal/` 下五份模板草案（说明页、用户协议、隐私政策、
    数据处理协议 DPA、软件许可协议）、根目录 `LICENSE` 权属声明。
    **均为模板草案，不构成法律意见，签署前必须由法务审核。**
  - `docs/操作手册.md` 一页纸操作手册（离线部署、管理员、账号管理、容器内的
    备份恢复命令、换品牌与装许可、常见故障）。
  - `.github/workflows/verify.yml` CI 门禁：依赖安装、前端构建、后端语法检查、
    交付物与版本号静态断言；明确把需运行服务与真实 API Key 的验收留给预发人工执行。
  - 离线安装包现在随包携带 `LICENSE`、`CHANGELOG.md`、`docs/`（协议 + 手册）与
    `templates/`（品牌 / 许可 / MCP 模板），`SHA256SUMS` 改为动态枚举全包文件。

### 变更

- `server/mcp.json` 清空为 `[]`，移除内置 demo 配置。
- 测试用 MCP 配置从 `server/mcp.json` 迁移到 `server/eval/fixtures/mcp-demo.json`。
- `.dockerignore` 新增排除 `server/eval`、`server/samples`、`server/*.md` 等
  验收脚本、样例与内部文档，使交付镜像只保留运行时代码。
- 前端标题改为中文、替换为自绘 favicon；`main.ts` 改为先加载品牌再挂载，
  `LoginGate` / `App` / `SidePanel` / `DocPanel` / `CandidatePanel` 改用品牌单例与术语字典。
- **HR 场景红线**：`server/score-resume.js` 的低分结论由「不通过」改为「需人工复核」，
  评分结果末尾固定附「辅助参考、不构成录用/淘汰决定、需人工复核」声明；
  阈值、权重与证据链逻辑不变。
- 三份 `package.json` 版本统一为 `1.0.0`；根与 server 的 `license` 从
  `ISC` / 空改为 `UNLICENSED`（商业私有化交付，不采用开源许可）。

### 修复

- 服务启动冒烟一度表现为「日志只停在 dotenv、健康检查 502」：根因是本机
  `NODE_OPTIONS` 被 IDE 注入了 shim，清空 `NODE_OPTIONS=` 后启动与接口全部正常；
  该前置条件已写入交付清单的故障速查。
- `docs/操作手册.md` 初版让客户机直接执行 `node scripts/setup.mjs` /
  `node server/backup.js`，但离线包内不含源码目录；已改为 `cp .env.example .env` 与
  `docker compose exec app node ...`。

### 已知限制

- **离线包验证状态（2026-11-29 更新）**：已按 `Dockerfile.offline` 内容清单完成
  **宿主机内容演练**（1:1 复刻镜像内容 + 生产模式，离线对话 14/14、RAG 本地向量 3/3、
  备份/恢复、前端离线性全过；详见 `docs/离线包演练记录.md`），并据此修复了
  sharp 预编译下载被墙导致全新构建机 `npm ci` 失败的问题（`server/.npmrc` 镜像配置）。
  **Docker 层（build / save / load / compose up / healthcheck）仍需在同款服务器演练**，
  演练记录里有逐条清单；在此之前不签发货。
- 无 CI 环境：本轮已补 `.github/workflows/verify.yml` 配置与本地等价检查，
  但**无法在 GitHub 上实跑验证**。
- 无多租户、无 SSO；云上数据为空库；删除用户全部数据仍需人工按运维流程处理
  （无自动化删除接口）；无数据留存自动清理定时任务。
- License 校验默认仅作提示、不阻断使用；HMAC 签名用于防误改与交付留痕，
  **不是防破解 DRM**，私有化交付下客户可接触镜像与源码。
  注意：`LICENSE_ENFORCE=1` 但漏配 `LICENSE_SIGN_SECRET` 时签名校验未启用
  （状态 `unsigned`、不阻断），验收必须核对状态为 `valid`。
- 协议四件套均为模板草案，含大量 `{{占位符}}`，未经法务审核不得直接签署。
- 品牌接口 `/api/branding` 是未登录可读的公开端点，只返回白名单字段；
  请勿在 `branding.json` 中写入任何密钥或内部信息。
