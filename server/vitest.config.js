/**
 * vitest.config.js —— 后端核心模块单测门禁（Phase 5）
 *
 * ===== 为什么单独一套配置，不塞进现有 node:test 脚本 =====
 * 现有 test-*.cjs 是「脚本式断言」：自己数 passed/failed、自己 process.exit。
 * 它们测的是跨模块契约（场景插件、隔离、恢复边界），适合继续用 node 原生跑。
 * 这里新增的 50+ 条是「函数级单测」：断言细、失败要能定位到行、要看覆盖率。
 * 两套并存、互不干扰：npm test 仍跑老脚本，npm run test:unit 跑这套。
 *
 * ===== 数据隔离（最容易踩的坑）=====
 * 项目里 db.js / paths.js 在模块加载时就解析数据目录并建库。
 * WorkBuddy 沙箱进程在桌面目录建 SQLite 会 disk I/O error（历史坑），
 * 所以必须在任何业务模块 require 之前把 APP_DATA_DIR / APP_DB_FILE 指到 /tmp。
 * 这里在 config 加载时（主进程）设置一次并清空测试目录，子进程继承环境。
 * setupFiles 里只做「确保目录存在」，绝不删库——单 fork 多文件时反复删会让
 * 先加载的 db 连接指向已被删除的文件。
 */
const fs = require('node:fs')
const path = require('node:path')

const TEST_DIR = '/tmp/ai-server-vitest'
fs.rmSync(TEST_DIR, { recursive: true, force: true })
fs.mkdirSync(TEST_DIR, { recursive: true })

process.env.APP_DATA_DIR = TEST_DIR
process.env.APP_DB_FILE = path.join(TEST_DIR, 'app.db')
process.env.SCENARIO = 'recruitment'
// 离线单测禁止下载 embedding 模型：rag-vector 只需要纯函数 tokenize/bm25Search
process.env.EMBEDDING_ALLOW_DOWNLOAD = '0'
process.env.TRANSFORMERS_CACHE = path.join(TEST_DIR, 'model-cache')

/** @type {import('vitest/config').UserConfig} */
module.exports = {
  test: {
    environment: 'node',
    // 测试文件用 CJS（业务模块全是 CJS），直接注入全局 describe/it/expect，
    // 避免 CJS 里 require('vitest') 的解析差异。
    globals: true,
    include: ['test-vitest/**/*.test.cjs'],
    setupFiles: ['./test-vitest/setup.cjs'],
    testTimeout: 30000,
    // db.js 是模块级单例（DatabaseSync 连接）：多进程各持一份会互相抢锁，
    // 单 fork 串行跑既避免锁竞争，也让模块缓存只初始化一次。
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    clearMocks: true,
    reporters: ['default'],
    // 覆盖率只算方案点名的七个核心模块。把 eval/ 脚本和 routes/ 全算进来，
    // 分母会被没测的几十个文件淹没，报告就失去「门禁」意义了。
    coverage: {
      provider: 'v8',
      include: [
        'auth.js',
        'quota.js',
        'rate-limit.js',
        'rag-vector.js',
        'chat-core.js',
        'model-fallback.js',
        'usage-store.js'
      ],
      reporter: ['text', 'json-summary']
    }
  }
}
