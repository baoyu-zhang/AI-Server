/**
 * setup.cjs —— 每个测试文件加载前的环境兜底。
 *
 * 目录清空与 APP_DATA_DIR 设置已在 vitest.config.js 主进程完成，
 * 这里只保证目录存在（子进程继承 env），不删库——多文件共享一个 db 单例，
 * 中途删文件会让已打开的 DatabaseSync 指向不存在的路径。
 */
const fs = require('node:fs')

const root = process.env.APP_DATA_DIR || '/tmp/ai-server-vitest'
fs.mkdirSync(root, { recursive: true })
