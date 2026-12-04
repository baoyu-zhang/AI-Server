'use strict'

const fs = require('node:fs')
const path = require('node:path')
const { config } = require('./config.cjs')
const { buildInitialStore } = require('./seed.cjs')

let state = null

function init() {
  fs.mkdirSync(path.dirname(config.dataFile), { recursive: true })
  if (fs.existsSync(config.dataFile)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(config.dataFile, 'utf8'))
      if (parsed && parsed.version === 1 && Array.isArray(parsed.candidates)) {
        state = parsed
        // P2 增量字段：老数据文件升级时不重置候选人和运行记录。
        if (!Array.isArray(state.memoryRules)) state.memoryRules = []
        return state
      }
      console.warn('[pilot] 数据文件格式异常，已重建种子数据')
    } catch (err) {
      console.warn('[pilot] 数据文件读取失败，已重建种子数据：', err.message)
    }
  }
  state = buildInitialStore()
  save()
  return state
}

function save() {
  if (!state) return
  const tmp = `${config.dataFile}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), 'utf8')
  fs.renameSync(tmp, config.dataFile)
}

function get() {
  if (!state) init()
  return state
}

function findCandidate(id) {
  return get().candidates.find(c => c.id === id) || null
}

function findJob(id) {
  return get().jobs.find(j => j.id === id) || null
}

function findRun(id) {
  return get().runs.find(r => r.id === id) || null
}

function upsertRun(run) {
  const s = get()
  const idx = s.runs.findIndex(r => r.id === run.id)
  if (idx >= 0) s.runs[idx] = run
  else s.runs.unshift(run)
  if (s.runs.length > 100) s.runs.length = 100
  save()
}

function maskSecret(secret) {
  if (!secret) return ''
  if (secret.length <= 8) return '****'
  return `${secret.slice(0, 4)}****${secret.slice(-4)}`
}

module.exports = {
  init, save, get, findCandidate, findJob, findRun, upsertRun, maskSecret
}
