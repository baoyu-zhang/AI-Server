/**
 * db.js —— 内置 SQLite 数据层（node:sqlite，Node 22+，零依赖）
 *
 * ===== 为什么选内置模块而不是 better-sqlite3 / PG =====
 * node:sqlite 随 Node 22 内置，没有原生编译问题（better-sqlite3 装错 Node 版本会直接起不来），
 * 也没有"本机要跑一个数据库服务"的运维负担。单文件、WAL 模式，M1 的用户/会话/对话落库够用。
 * 将来切 PG 时只动这一个文件——表结构是标准 SQL，上层全走 prepare().get/all/run。
 *
 * ===== 管哪些表 =====
 *   users       注册用户（scrypt 密码哈希，见 auth.js）
 *   sessions    登录会话（opaque token 存库：可撤销、无签名算法坑，30 天过期）
 *   threads     对话线程（服务端历史的第一级：列表页用）
 *   thread_runs 每轮 run 的完整消息快照（读历史时取 thread 最新一轮的快照还原整段对话）
 *   audit_log   操作审计（谁在什么时候批准了什么写操作、登录失败多少次）
 *   chat_images 聊天图片元数据（图片本体在 data/images，见 image-store.js）
 *   session_files 会话文档附件元数据（切块文本与向量在 uploads/session-files/*.json）
 *
 * ===== 审计为什么单独一张表 =====
 * 会话快照里也能看到"批了什么"，但那是对话数据：用户看不到别人的、删线程就没了、
 * 结构化查询还得解析 JSON。审计要的是反过来——只追加、可按人/按动作/按时间检索。
 * 因此独立成表，写入点只有一处（executeApprovalTool），不改就查得到。
 *
 * 路径可用 APP_DB_FILE 覆盖：测试脚本指到 /tmp，不碰正式库。
 *
 * ===== 版本化迁移（PRAGMA user_version + 有序 MIGRATIONS） =====
 * 早期是四个散落的「PRAGMA table_info 探测 → 缺列才 ALTER」块，虽然幂等，但存在两个问题：
 *   ① 看不出「当前库跑到第几版」，出事故时无法回答「这个客户是不是漏了某次迁移」；
 *   ② 以后每加一次改动就多一个平铺的块，二十个之后没人敢动。
 * 现在统一收进文件末尾的 MIGRATIONS 数组，每项带 version / name / up()，
 * 启动时读 PRAGMA user_version，只跑比当前版本新的那些，跑完把版本号写回。
 * 每个 up() 内部仍保留列探测（双保险）：老库版本是 0，会重跑 1~5 次，但探测到列已存在就跳过，
 * 所以从任何历史版本升级到 SCHEMA_VERSION 都是安全的、可重复执行的。
 *
 * 版本台账：
 *   1  thread_runs.state      —— 恢复历史会话时一并还原共享状态
 *   2  users.role             —— RBAC 管理员
 *   3  users.quota_daily      —— 用户级每日 Token 配额
 *   4  users.disabled         —— P2「产品化」账号停用开关
 *   5  session_files 表       —— 第一阶段「能装」：会话附件不再只活在内存里
 *   6  user_memory 扩展       —— 记忆软取代 / 重要性 / 衰减 / 分类
 *   7  model_usage.run_id 唯一 —— 同 run 重放不再重复计费（先清历史重复再建索引）
 */
const { DatabaseSync } = require('node:sqlite')
const path = require('node:path')
const fs = require('node:fs')//文件系统模块的惯用变量名

// 路径统一由 paths.js 决定：本机仍是 server/data，云上则指向挂载卷（见 paths.js 顶部说明）。
// 仍支持旧的 APP_DB_FILE 覆盖，测试脚本可以指到 /tmp 而不碰正式库。
const DB_FILE = require('./paths').PATHS.DB_FILE
fs.mkdirSync(path.dirname(DB_FILE), { recursive: true }) //在打开数据库文件之前确保目录已经存在


function initializeSchema(targetDb) {

// WAL：写不阻塞读，掉电也不容易丢半个事务。单机服务的标准配置。
targetDb.exec('PRAGMA journal_mode = WAL;')//切到 WAL 日志模式 → 读写并发 + 崩溃不丢半事务
targetDb.exec('PRAGMA foreign_keys = ON;')//打开外键检查 → 保证引用完整性（且每次连接都要开）
// busy_timeout：另一个连接（备份脚本、外部工具、将来可能的第二进程）正持有写锁时，
// 不要立刻抛 SQLITE_BUSY，而是最多等 5 秒。默认 0 会让并发写直接失败——
// 单进程内共享一个连接时几乎碰不到，但备份/迁移/外部 sqlite3 接入时是真实风险。
// 5 秒足够覆盖正常的短事务，又不会让故障请求挂太久。
targetDb.exec('PRAGMA busy_timeout = 5000;')

targetDb.exec(`
CREATE TABLE IF NOT EXISTS users (  
  id            TEXT PRIMARY KEY,
  username      TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,           -- 格式 scrypt$<saltHex>$<hashHex>
  created_at    INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  token      TEXT PRIMARY KEY,           -- 32 字节随机数的 hex，明文存库（库里丢库等于全丢，加密无意义）
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- ===== SSO 免登录（票据交换） =====
-- 外部身份 → 本地用户的映射，放在租户库内（和 users 同库）：
-- 同一个外部用户在不同租户里是不同的本地用户，身份跟着租户走。
CREATE TABLE IF NOT EXISTS sso_identities (
  issuer       TEXT NOT NULL,             -- 签发方标识（客户系统），对应 SSO_ISSUERS 里的 iss
  external_id  TEXT NOT NULL,             -- 客户系统里的唯一用户 id（票据 payload.sub）
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT '',  -- 票据里的 name，仅展示用
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (issuer, external_id)
);
-- 票据防重放：jti 用过即记录，撞主键 = 重放请求直接拒绝。
-- 每次登录顺手清过期行，表不膨胀（票据 TTL 秒级，行数 ≈ 最近登录数）。
CREATE TABLE IF NOT EXISTS sso_used_tickets (
  jti TEXT PRIMARY KEY,
  exp INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS threads (
  id         TEXT PRIMARY KEY,           -- 即 AG-UI 的 threadId
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title      TEXT NOT NULL DEFAULT '',   -- 取首条用户消息前 30 字，列表页展示
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_threads_user ON threads(user_id, updated_at);
CREATE TABLE IF NOT EXISTS thread_runs (
  run_id     TEXT PRIMARY KEY,           -- 即 AG-UI 的 runId
  thread_id  TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  user_id    TEXT NOT NULL,
  messages   TEXT NOT NULL,              -- 本轮结束时 AG-UI messages 的完整 JSON 快照
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_runs_thread ON thread_runs(thread_id, created_at);
CREATE TABLE IF NOT EXISTS audit_log (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT,                       -- 操作者；登录失败等场景可能是 NULL
  actor      TEXT,                       -- 冗余存用户名：用户改名/删号后审计仍可读
  action     TEXT NOT NULL,              -- 动作标识，如 tool.deleteDocument / auth.login_failed
  target     TEXT,                       -- 作用对象（文档名、候选人 id、用户名）
  detail     TEXT,                       -- 结果或参数摘要（JSON 字符串）
  ip         TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_user ON audit_log(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action, created_at);
CREATE TABLE IF NOT EXISTS model_usage (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_id     TEXT NOT NULL,           -- 即 AG-UI 的 threadId
  run_id        TEXT NOT NULL,
  user_id       TEXT NOT NULL,
  model         TEXT NOT NULL,           -- 实际使用的模型 id（视觉/推理切换会不同）
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens  INTEGER NOT NULL DEFAULT 0,
  steps         INTEGER NOT NULL DEFAULT 1, -- 本轮 ReAct 走了几步
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_user ON model_usage(user_id, created_at);

-- ===== 跨会话长期记忆 =====
-- 存"关于某个用户的稳定事实"（称呼、偏好、职责等），由模型在对话中通过 remember
-- 工具主动写入，每轮对话注入 system 上下文——这样换会话/换设备模型仍然"记得"。
-- 为什么不存对话摘要：摘要体积大、噪声多，注入会挤占上下文；只存离散事实，
-- 一条一句话，几十条也才几百 token。
CREATE TABLE IF NOT EXISTS user_memory (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, -- 记忆归属于人，不归属于会话
  content    TEXT NOT NULL,             -- 一句话事实，如"用户叫小明，偏好简洁回答"
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_user ON user_memory(user_id, created_at);

-- ===== 会话图片（聊天里发的图） =====
-- 图片本体放磁盘（data/images），这里只存元数据与路径：
-- ① 消息快照每轮都整份存一遍，图片塞进 JSON 会指数级放大；
-- ② 图片要能按用户归属做鉴权（签名 URL 由 image-store.js 生成）。
CREATE TABLE IF NOT EXISTS chat_images (
  file_id    TEXT PRIMARY KEY,           -- 上传时生成，同时拼进图片访问 URL
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  file_name  TEXT NOT NULL,
  mime       TEXT NOT NULL,
  size       INTEGER NOT NULL,
  path       TEXT NOT NULL,              -- 磁盘绝对路径
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chat_images_user ON chat_images(user_id, created_at);

-- ===== API Key 与 Webhook（多租户分库后必须随库一起建）=====
-- 这两张表原先由 api-keys.js / webhook-store.js 在模块加载时各自 db.exec 建。
-- 单库时没问题；分库后租户库是 initializeSchema 建的，模块级那段只会在默认库执行一次，
-- 租户库就会缺表 → 租户一调 /api/keys 就 "no such table: api_keys"。
-- 所以把建表语句收进这里，保证每个租户库 schema 完整。两处都保留 CREATE IF NOT EXISTS，
-- 幂等，重复执行无害。
CREATE TABLE IF NOT EXISTS api_keys (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT '',
  key_prefix   TEXT NOT NULL,
  key_hash     TEXT NOT NULL UNIQUE,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at   INTEGER
);
CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);
CREATE TABLE IF NOT EXISTS webhooks (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url         TEXT NOT NULL,
  events      TEXT NOT NULL,
  secret      TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  disabled_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_webhooks_user ON webhooks(user_id);
`)

// ===========================================================================
// 版本化迁移（第一阶段「能装」补强）
// ===========================================================================
// 为什么要有 user_version：散落的幂等 ALTER 虽然不会写坏库，但运维时无法回答
//「眼前这个客户的库跑到哪一版了」。有了版本号，升级脚本、启动日志、故障复盘
// 都有唯一的事实来源；以后加迁移只要往 MIGRATIONS 追加一项并抬高 SCHEMA_VERSION。
//
// 为什么要保留 up() 内部的列探测：线上已有库是从「没有版本号」的旧代码建出来的，
// PRAGMA user_version 还是 0，启动时会把 1~5 全部重跑一遍。若 up() 直接 ALTER，
// 遇到已经存在的列就会报 duplicate column。探测一次即可兼容所有历史库，
// 这是「版本化」与「幂等」两道保险叠加，不是冗余。
// ===========================================================================
const SCHEMA_VERSION = 8

/**
 * 列不存在才执行 DDL。
 * @param {string} table 表名（只由本文件的常量传入，不接收外部输入，拼进 SQL 是安全的）
 * @param {string} column 要检查的列名
 * @param {string} ddl 缺列时执行的 ALTER TABLE 语句
 * @returns {boolean} 是否真的执行了 DDL
 */
function addColumnIfMissing(table, column, ddl) {
  // PRAGMA table_info 返回一行一列的信息，取 name 就是已有列名清单
  const cols = targetDb.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name)
  if (cols.includes(column)) return false
  targetDb.exec(ddl)
  return true
}

/**
 * 迁移台账：按 version 升序执行，每项只跑一次（跑完写回 user_version）。
 * 新增迁移的正确姿势：往数组末尾追加 { version: SCHEMA_VERSION + 1, ... }，
 * 同时把 SCHEMA_VERSION 加一；**不要修改已有项的 version 或删掉已有项**，
 * 否则老库会跳过本该执行的迁移。
 */
const MIGRATIONS = [
  {
    version: 1,
    name: 'thread_runs.state（历史会话还原共享状态）',
    up() {
      // state 存本轮结束时 AG-UI 共享状态的 JSON（sources/phase 等），
      // 恢复历史会话时一起还给前端，引用来源等跨轮信息不再丢。
      if (addColumnIfMissing('thread_runs', 'state', 'ALTER TABLE thread_runs ADD COLUMN state TEXT;')) {
        console.log('[db] v1 thread_runs 已新增 state 列')
      }
    }
  },
  {
    version: 2,
    name: 'users.role（RBAC 管理员）',
    up() {
      // 谁是 admin 由 ADMIN_USERNAME 环境变量在启动时引导（见 index.js），
      // 库里只存结果——环境变量丢了也不会出现「无主的管理员」。
      if (addColumnIfMissing('users', 'role', "ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'user';")) {
        console.log('[db] v2 users 已新增 role 列')
      }
    }
  },
  {
    version: 3,
    name: 'users.quota_daily（用户级每日 Token 配额）',
    up() {
      // NULL = 跟全局默认走（见 quota.js）。一个用户最多一条配置，
      // 加列比建一张配置表少一次 JOIN，所以当初就选了加列。
      if (addColumnIfMissing('users', 'quota_daily', 'ALTER TABLE users ADD COLUMN quota_daily INTEGER;')) {
        console.log('[db] v3 users 已新增 quota_daily 列')
      }
    }
  },
  {
    version: 4,
    name: 'users.disabled（账号停用开关）',
    up() {
      // 停用状态必须持久化在用户行上：进程重启、多实例都要一致，
      // 且 requireAuth 每次查用户行时顺手就能读到，不用多一次查询。
      // DEFAULT 0 保证历史账号与旧 INSERT 代码升级后仍是「正常」，不会一升级把全库锁死。
      if (addColumnIfMissing('users', 'disabled', 'ALTER TABLE users ADD COLUMN disabled INTEGER NOT NULL DEFAULT 0;')) {
        console.log('[db] v4 users 已新增 disabled 列')
      }
    }
  },
  {
    version: 5,
    name: 'session_files（会话文档附件持久化）',
    up() {
      // ===== 为什么需要这张表 =====
      // 改造前，用户上传的 PDF/Word 被解析成「文本块 + 512 维向量」后只存在
      // session-files.js 的内存 Map 里，进程一重启（Railway 每次 Redeploy 也算）
      // 就全没了：聊天记录还在，但追问「我刚传的简历里写了什么」模型答不上来。
      // 图片附件早已由 image-store.js 落盘 + hydrateSessionImages 回填，
      // 文档附件是最后一块没落地的会话数据，这张表就是补上它。
      //
      // ===== 为什么元数据入表、内容落磁盘 JSON =====
      // 一个 PDF 的切块文本 + 向量 JSON 动辄几百 KB 到几 MB，若整份塞进 app.db，
      // 库文件会迅速膨胀，拖慢每次 VACUUM INTO 备份。所以沿用 chat_images 的既有范式：
      // 表存可检索的元数据，大块内容放 uploads/session-files/<file_id>.json，
      // 文件名由 file_id 推导，不需要额外存路径列（卷整体搬家也不会失效）。
      //
      // ===== 为什么不加外键 REFERENCES users(id) =====
      // 老调用点可能传空 userId（例如内部脚本），加了外键会直接插入失败；
      // 而且本表的数据清理由 session-files-store.js 的 deleteByUser 显式负责，
      // 与「删用户」事务配合，比依赖级联更可控（也便于只清附件不清账号）。
      targetDb.exec(`
        CREATE TABLE IF NOT EXISTS session_files (
          file_id    TEXT PRIMARY KEY,                  -- 与磁盘 JSON 同名，也是前端拿到的 id
          session_id TEXT NOT NULL,                    -- 属于哪个会话；重启后按它整组回填内存
          user_id    TEXT NOT NULL DEFAULT '',         -- 归属用户，供合规删除/按人清理
          file_name  TEXT NOT NULL,
          size       INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_session_files_session ON session_files(session_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_session_files_user ON session_files(user_id);
      `)
      console.log('[db] v5 已创建 session_files 表与索引')
    }
  },
  {
    version: 6,
    name: 'user_memory 扩展（软取代 / 重要性 / 衰减 / 分类）',
    up() {
      // ===== 为什么加这些列 =====
      // 原表只有 user_id / content / created_at 三个字段，只能表达"一句话事实 + 写入时间"，
      // 导致四个能力做不出来：
      //   ① 无法软取代：矛盾记忆只能硬删（forget 精确匹配原文），模型忘了先删就两条并存且无标记，
      //      注入时只能靠日期让模型自己猜哪条对。superseded_by 让"新事实取代旧事实"
      //      变成数据状态，而不是依赖模型自觉。
      //   ② 无法按重要性淘汰：原来只有 created_at，淘汰规则是"最旧先出"，
      //      "用户对花生过敏"会被"用户今天想喝咖啡"挤掉。
      //      importance 存 LLM 打的 0-100 分，淘汰时按 importance × decay 加权。
      //   ③ 无法做时效衰减：只有写入时间，没有"最近什么时候被用过"，
      //      长期没用过的记忆和昨天用过的记忆在注入时权重一样。
      //      last_used_at + access_count 支撑 Mem0 式 decay（最近访问加权、长期未用降权）。
      //   ④ 无法分层注入：改成"核心记忆全量注入 + 一般记忆按需检索"后，
      //      需要一个稳定的分类依据，category 存 identity/preference/constraint/fact。
      //
      // ===== 为什么每列都带 DEFAULT =====
      // 历史库里的老记忆没有这些值，必须给合理默认值而不是 NULL：
      //   importance=50（中位分，不因升级就立刻被淘汰）、confidence=1（老数据是明确写入的）、
      //   superseded_by=NULL（老数据都视为有效）、category='fact'（最保守的分类）。
      //   last_used_at=0 表示"从未被使用过"，衰减计算时用 created_at 兜底（见 memory-store.js）。
      const cols = [
        ['updated_at', 'ALTER TABLE user_memory ADD COLUMN updated_at INTEGER NOT NULL DEFAULT 0;'],
        ['last_used_at', 'ALTER TABLE user_memory ADD COLUMN last_used_at INTEGER NOT NULL DEFAULT 0;'],
        ['importance', 'ALTER TABLE user_memory ADD COLUMN importance INTEGER NOT NULL DEFAULT 50;'],
        ['confidence', 'ALTER TABLE user_memory ADD COLUMN confidence REAL NOT NULL DEFAULT 1.0;'],
        ['access_count', 'ALTER TABLE user_memory ADD COLUMN access_count INTEGER NOT NULL DEFAULT 0;'],
        ['superseded_by', 'ALTER TABLE user_memory ADD COLUMN superseded_by INTEGER;'],
        ['category', "ALTER TABLE user_memory ADD COLUMN category TEXT NOT NULL DEFAULT 'fact';"]
      ]
      for (const [col, ddl] of cols) {
        if (addColumnIfMissing('user_memory', col, ddl)) {
          console.log(`[db] v6 user_memory 已新增 ${col} 列`)
        }
      }
      // 支撑两条高频查询：只取有效记忆（superseded_by IS NULL）、按用户+时间排序
      targetDb.exec('CREATE INDEX IF NOT EXISTS idx_memory_active ON user_memory(user_id, superseded_by, created_at);')
    }
  },
  {
    version: 7,
    name: 'model_usage.run_id 唯一（同 run 重放不再重复计费）',
    up() {
      // ===== 为什么加这个唯一索引 =====
      // saveRun（thread_runs）是 UPSERT：重放同一 runId 只有一条快照；
      // saveUsage 却是裸 INSERT：同一个 runId 重放一次（客户端重试 / interrupt 后
      // resume 再走一遍 finally），token 用量就落两条——配额 SUM 翻倍、账单翻倍。
      // 实测：同 runId 写两次，配额统计从 1500 变 3000。
      //
      // ===== 为什么先删重复再建索引 =====
      // 历史库里可能已经有重复行（正是这个缺陷造成的），带着重复 CREATE UNIQUE INDEX
      // 会直接失败、服务起不来。先按 run_id 分组保留最早一条（MIN(id)）删掉其余，
      // 再建索引——删除只影响重复记录中的多余副本，不丢任何一次真实调用。
      targetDb.exec(`
        DELETE FROM model_usage WHERE id NOT IN (
          SELECT MIN(id) FROM model_usage GROUP BY run_id
        );
      `)
      targetDb.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_run ON model_usage(run_id);')
      console.log('[db] v7 model_usage.run_id 唯一索引已建立（历史重复已清理）')
    }
  },
  {
    version: 8,
    name: 'model_usage 加线上观测指标（首 token 耗时、总耗时、工具调用统计、run 成败）',
    up() {
      // ===== 为什么一次性加这么多列 =====
      // 这些都是"每次 run 只写一次、admin 侧聚合查询用"的指标——拆开做多次迁移
      // 启动时会多跑 N 次 addColumnIfMissing，启动时间线性涨；一次性加齐幂等函数
      // 探测完所有列后就跳过，对已有库零影响。
      const cols = [
        ['first_token_ms',    'ALTER TABLE model_usage ADD COLUMN first_token_ms INTEGER;'],
        ['total_ms',          'ALTER TABLE model_usage ADD COLUMN total_ms INTEGER;'],
        ['tool_calls_count',  'ALTER TABLE model_usage ADD COLUMN tool_calls_count INTEGER NOT NULL DEFAULT 0;'],
        ['tool_success_count','ALTER TABLE model_usage ADD COLUMN tool_success_count INTEGER NOT NULL DEFAULT 0;'],
        ['tool_failure_count','ALTER TABLE model_usage ADD COLUMN tool_failure_count INTEGER NOT NULL DEFAULT 0;'],
        ['run_success',       'ALTER TABLE model_usage ADD COLUMN run_success INTEGER NOT NULL DEFAULT 1;']
      ]
      let added = 0
      for (const [name, ddl] of cols) {
        if (addColumnIfMissing('model_usage', name, ddl)) added++
      }
      if (added > 0) {
        console.log(`[db] v8 model_usage 观测指标列已补齐（新增 ${added} 列）`)
      } else {
        console.log('[db] v8 model_usage 观测指标列已存在，跳过')
      }
    }
  }
]

{
  // PRAGMA user_version 是 SQLite 内置的用户版本号，存在数据库文件头里，随备份一起走。
  // 新库读到 0，逐个执行所有迁移；已是最新版本的库一个都不跑，启动零开销。
  const row = targetDb.prepare('PRAGMA user_version').get()
  const current = Number(row?.user_version || 0)
  for (const migration of MIGRATIONS) {
    if (current >= migration.version) continue
    migration.up()
    // 每跑完一项就立刻写回版本：万一中途崩在第 3 项，下次启动从第 3 项续跑，
    // 不会把已成功的 1、2 再执行一遍（虽然探测能兜住，但少做无用功）。
    targetDb.exec(`PRAGMA user_version = ${migration.version}`)
    console.log(`[db] 迁移完成 v${migration.version}：${migration.name}`)
  }
  if (current < SCHEMA_VERSION) {
    console.log(`[db] schema 版本：${current} → ${SCHEMA_VERSION}（共 ${MIGRATIONS.length} 项迁移）`)
  }
}
}

// ===========================================================================
// 多租户路由（阶段 1）
// ===========================================================================
// 上面这段「建库 + 迁移」现在收在 initializeSchema(targetDb) 里，默认库和新租户库
// 走完全相同的初始化——不会因为新库漏跑某个 ALTER 就出现「租户库少了列」的怪问题。
// 对外仍然导出一个 db 对象，所有旧的 db.prepare()/db.exec() 调用点一行都不用改：
// Proxy 根据当前租户上下文把方法转发到对应的 DatabaseSync 实例。
//
// 关键：没有租户上下文时落到默认库，也就是原来的 DB_FILE。所以阶段 1 上线后，
// 老功能（包括启动期脚本、定时任务、工具内部调用）看到的还是原来那一个库。
const tenant = require('./tenant')

const defaultDb = new DatabaseSync(DB_FILE)
initializeSchema(defaultDb)

/** tenantId -> DatabaseSync。默认库先放进去，新租户库按需打开 */
const tenantDbs = new Map([[tenant.DEFAULT_TENANT, defaultDb]])

/**
 * 取某个租户的库。第一次访问时自动建目录、建表、跑迁移，之后复用连接。
 * 未注册 / 已停用的租户直接抛错——不允许「随便编个 id 就自动生成一个库」，
 * 那会让拼错 id 的请求静默落到空库，问题极难排查。
 */
function getTenantDb(id) {
  const tid = id || tenant.DEFAULT_TENANT
  if (tenantDbs.has(tid)) return tenantDbs.get(tid)
  const record = tenant.getTenant(tid)
  if (!record) throw new Error(`租户未注册：${tid}`)
  if (record.status !== 'active') throw new Error(`租户已停用：${tid}`)
  const file = tenant.tenantDbFile(tid)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const instance = new DatabaseSync(file)
  try {
    initializeSchema(instance)
  } catch (err) {
    try { instance.close() } catch { /* 初始化失败时关不掉也不影响抛错 */ }
    throw err
  }
  tenantDbs.set(tid, instance)
  console.log(`[db] 租户库已加载：${tid} -> ${file}`)
  return instance
}

/** 关停时关闭所有租户连接，让每个库的 WAL 都正常 checkpoint */
function closeAll() {
  for (const [id, instance] of tenantDbs) {
    try { instance.close() } catch (err) { console.warn(`[db] 关闭租户 ${id} 的库失败：${err.message}`) }
  }
  tenantDbs.clear()
}

/**
 * 关闭单个租户的连接并从缓存移除。给"删除租户"用：不先关连接就改名/删目录，
 * SQLite 的 WAL/-shm 句柄还开着，删完进程里残留的缓存连接再写一次就会把
 * 已删除的路径重新建出来——那才是真事故。之后对该租户的访问会走 getTenantDb
 * 重新打开（此时注册表已无记录，直接报"租户未注册"，符合预期）。
 */
function closeForTenant(id) {
  const instance = tenantDbs.get(id)
  if (!instance) return false
  tenantDbs.delete(id)
  try { instance.close() } catch (err) { console.warn(`[db] 关闭租户 ${id} 的库失败：${err.message}`) }
  return true
}

/**
 * 路由代理：业务代码看到的还是那个 db.prepare()/db.exec()，
 * 实际执行的是当前租户对应的连接。close() 特判为关闭全部，
 * 否则优雅关闭只会关掉默认库，租户库的 WAL 会留在磁盘上。
 */
const router = new Proxy({}, {
  get(_target, prop) {
    if (prop === 'getDefault') return () => defaultDb
    if (prop === 'getForTenant') return getTenantDb
    if (prop === 'getOpenTenants') return () => [...tenantDbs.keys()]
    if (prop === 'closeForTenant') return closeForTenant
    if (prop === 'closeAll') return closeAll
    if (prop === 'close') return closeAll
    const instance = getTenantDb(tenant.getTenantId())
    const value = instance[prop]
    return typeof value === 'function' ? value.bind(instance) : value
  }
})

module.exports = router
