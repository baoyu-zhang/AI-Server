/**
 * build-info.js —— 版本号与构建时间（多份部署台账的基础）
 *
 * ===== 为什么不能只用 package.json 的 version =====
 * 私有化交付里同一个 "1.0.0" 会打出很多个包（改一行配置、补一个 bug 就重打），
 * 客户报"我这是 1.0.0"时根本对不上是哪一份。所以版本必须带构建标识：
 * 构建时由 scripts/build-offline-bundle.sh 写入 VERSION.json（git commit + 构建时间），
 * 运行时优先读它；开发机上没有这个文件就回落到 package.json + git。
 *
 * ===== 为什么不用 git 命令在运行时读 =====
 * 客户镜像里没有 .git 目录（.dockerignore 排除了），运行时 git rev-parse 必然失败。
 * 所以构建期固化、运行期只读文件，不依赖任何外部命令。
 */
const fs = require('node:fs')
const path = require('node:path')

const VERSION_FILE = path.join(__dirname, 'VERSION.json')
const PKG_FILE = path.join(__dirname, '..', 'package.json')

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (_) {
    return null
  }
}

/** 从 .git/HEAD 直接读 commit，不调 git 命令（客户镜像无 git，开发机可用） */
function readGitCommit() {
  try {
    const head = fs.readFileSync(path.join(__dirname, '..', '.git', 'HEAD'), 'utf8').trim()
    if (!head.startsWith('ref:')) return head.slice(0, 12)
    const ref = head.slice(5).trim()
    const refFile = path.join(__dirname, '..', '.git', ref)
    if (fs.existsSync(refFile)) return fs.readFileSync(refFile, 'utf8').trim().slice(0, 12)
    // packed-refs 兜底
    const packed = fs.readFileSync(path.join(__dirname, '..', '.git', 'packed-refs'), 'utf8')
    const line = packed.split('\n').find(l => l.endsWith(' ' + ref))
    return line ? line.split(' ')[0].slice(0, 12) : null
  } catch (_) {
    return null
  }
}

function getBuildInfo() {
  const pkg = readJson(PKG_FILE) || {}
  const stamped = readJson(VERSION_FILE)
  return {
    version: stamped?.version || pkg.version || 'unknown',
    commit: stamped?.commit || readGitCommit() || null,
    builtAt: stamped?.builtAt || null,
    // 短版本号：给前端页脚和日志用，一行放得下
    display: [stamped?.version || pkg.version || 'unknown', stamped?.commit || readGitCommit()].filter(Boolean).join('@')
  }
}

module.exports = { getBuildInfo, VERSION_FILE }
