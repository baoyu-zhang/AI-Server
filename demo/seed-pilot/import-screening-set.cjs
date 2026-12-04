#!/usr/bin/env node
'use strict'
/**
 * 把 pilot-screening-set.json 导入试点系统，用于 HR 盲测试点。
 *
 * 两个关键设计：
 * 1. 只导入业务字段（id/name/jobId/years/education/skills/resume），
 *    screening / decision 强制置空——预置评分会让盲测失真。
 * 2. expectedTier / expectedVerdict / rationale 是主持人手里的标准答案，
 *    绝不写进试点 store（HR 在页面上能看到 store 内容），单独导出成 CSV。
 *
 * 用法：
 *   node demo/seed-pilot/import-screening-set.cjs --dry-run   # 预览
 *   node demo/seed-pilot/import-screening-set.cjs --apply     # 落地（先自动备份）
 *   node demo/seed-pilot/import-screening-set.cjs --restore   # 从最近备份恢复
 */
const fs = require('node:fs')
const path = require('node:path')

const DATA_DIR = path.join(__dirname, 'data')
const SET_FILE = path.join(DATA_DIR, 'pilot-screening-set.json')
const STORE_FILE = path.join(DATA_DIR, 'pilot-store.json')
const ANSWER_FILE = path.join(DATA_DIR, 'pilot-screening-answers.csv')
const BACKUP_PREFIX = 'pilot-store.backup-'

const apply = process.argv.includes('--apply')
const restore = process.argv.includes('--restore')
const dryRun = !apply && !restore

function latestBackup() {
  return fs.readdirSync(DATA_DIR)
    .filter(f => f.startsWith(BACKUP_PREFIX))
    .sort()
    .pop()
}

function csvCell(v) {
  const s = String(v ?? '')
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function main() {
  if (restore) {
    const name = latestBackup()
    if (!name) throw new Error('没有找到备份文件')
    fs.copyFileSync(path.join(DATA_DIR, name), STORE_FILE)
    console.log(`已从 ${name} 恢复试点数据`)
    return
  }

  const set = JSON.parse(fs.readFileSync(SET_FILE, 'utf8'))
  const store = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'))
  const now = Date.now()

  // 业务字段白名单——答案字段绝不进入 store
  const candidates = set.candidates.map(c => ({
    id: c.id,
    name: c.name,
    jobId: c.jobId,
    years: c.years,
    education: c.education,
    skills: c.skills,
    resume: c.resume,
    status: 'new',
    screening: null,
    decision: null,
    createdAt: now
  }))

  // 岗位：保留已有岗位，试点岗位按 id 覆盖（幂等）
  const jobs = store.jobs.filter(j => j.id !== set.job.id).concat([set.job])

  // 标准答案 CSV：主持人对照用，不放进 store
  const answerLines = [
    ['候选人ID', '姓名', '预期档位', '预期判定', '设计理由'].join(','),
    ...set.candidates.map(c => [c.id, c.name, c.expectedTier, c.expectedVerdict, c.rationale].map(csvCell).join(','))
  ]
  const answers = answerLines.join('\n') + '\n'

  console.log(`岗位: ${set.job.title}（${set.job.id}）`)
  console.log(`候选人: ${candidates.length} 人（screening/decision 置空）`)
  console.log(`答案 CSV: ${answerLines.length - 1} 行（含理由，仅主持人可见）`)
  console.log(`现有试点数据: ${store.candidates.length} 候选人 / ${store.runs.length} 运行记录 → 将被替换`)

  if (dryRun) {
    console.log('\n[dry-run] 未写入。用 --apply 落地，--restore 回滚。')
    return
  }

  // 先备份现有 store
  const backup = path.join(DATA_DIR, `${BACKUP_PREFIX}${new Date().toISOString().replace(/[:.]/g, '-')}.json`)
  fs.copyFileSync(STORE_FILE, backup)
  console.log(`\n已备份: ${path.basename(backup)}`)

  const next = {
    ...store,
    jobs,
    candidates,
    runs: [],           // 试点场次重开，运行记录清空
    webhookEvents: [],  // 回调记录清空，避免混入旧场次
    memoryRules: []     // 岗位记忆清空——盲测时 AI 不应带历史规则
  }
  fs.writeFileSync(STORE_FILE, JSON.stringify(next, null, 2), 'utf8')
  fs.writeFileSync(ANSWER_FILE, answers, 'utf8')
  console.log(`已写入 ${STORE_FILE}`)
  console.log(`标准答案 ${ANSWER_FILE}（请主持人保管，不要发给 HR）`)
  console.log('\n注意：试点服务需重启才会重新读取 store（配置在启动时加载）')
}

try {
  main()
} catch (err) {
  console.error('失败:', err.message)
  process.exitCode = 1
}
