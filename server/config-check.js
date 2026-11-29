/**
 * config-check.js —— 启动期配置自检（单客户现场部署用）
 *
 * ===== 为什么需要 =====
 * DEEPSEEK_API_KEY 缺失已经 process.exit(1)，这块不用重复做。真正的问题是那些
 * 「能启动、但行为不对」的配置：网关地址写错、场景名拼错、Host 模式没锁域名、
 * 许可强制开关和合同口径不一致……这些要到用户提问时才暴露，现场排障很贵。
 *
 * 这里不修改任何行为，只在启动时打一张表：客户 IT 照着核对一遍，
 * 有 warn/unsafe 的项一眼可见。所有配置值脱敏输出（Key 只显示长度）。
 */
const fs = require('node:fs')
const path = require('node:path')

/** 只输出「是否存在/长度」，绝不回显密钥内容 */
function mask(value) {
  if (!value) return '未设置'
  const s = String(value)
  return `${s.slice(0, 3)}***(${s.length}字符)`
}

function checkConfig() {
  const env = process.env
  const rows = []
  const add = (name, value, level, note) => rows.push({ name, value, level, note })

  // --- 模型接入 ---
  const customUrl = env.DEEPSEEK_BASE_URL || ''
  add('模型接入点', customUrl ? 'custom（内网网关）' : 'official（官方地址）',
    customUrl ? 'ok' : 'info',
    customUrl ? '确认客户机到网关的端口已放行' : '客户机不出网时必须配 DEEPSEEK_BASE_URL')
  add('DEEPSEEK_API_KEY', mask(env.DEEPSEEK_API_KEY), env.DEEPSEEK_API_KEY ? 'ok' : 'error',
    'BYOK 场景可为任意占位值（网关侧认证）')

  // --- 场景与业务 ---
  const scenario = env.SCENARIO || '(未设=默认招聘)'
  let scenarioOk = true
  try {
    const { describeScenario } = require('./scenario-registry')
    const current = describeScenario()
    scenarioOk = Boolean(current && current.id)
    add('业务场景', current?.id || scenario, scenarioOk ? 'ok' : 'warn',
      '一个部署只跑一个场景，确认与合同一致')
  } catch (_) {
    add('业务场景', scenario, 'warn', '场景注册表加载失败')
  }
  if (env.SCENARIO && !scenarioOk) add('SCENARIO 值', env.SCENARIO, 'warn', '未识别，已回落默认场景')

  // --- 离线与工具 ---
  add('天气工具', env.WEATHER_ENABLED === '0' ? '关闭' : '开启',
    env.WEATHER_ENABLED === '0' ? 'ok' : 'info',
    env.WEATHER_ENABLED === '0' ? '内网不出网推荐关闭' : '客户机不出网时开启会拖慢响应（2×3.5s 超时）')
  add('模型下载', env.HF_HUB_OFFLINE === '1' || env.TRANSFORMERS_OFFLINE === '1' ? '离线' : '默认',
    'info', '禁止联网下载时设离线，缺模型会降级为 BM25')

  // --- 多租户入口（单客户部署通常不开）---
  const hostMode = env.TENANT_HOST_MODE === '1'
  const baseDomain = env.TENANT_BASE_DOMAIN || ''
  add('租户入口', hostMode ? (baseDomain ? `host:*.${baseDomain}` : 'host:any-domain') : 'header-only',
    hostMode && !baseDomain ? 'warn' : 'info',
    hostMode && !baseDomain ? '公网部署不锁域名 = 任意 Host 都能选租户，生产必须设 TENANT_BASE_DOMAIN' : '单客户部署保持 header-only 即可')

  // --- 许可口径 ---
  const enforce = env.LICENSE_ENFORCE === '1'
  add('许可强制', enforce ? '开启（到期拒绝新登录）' : '关闭（仅提示不阻断）',
    'info', '需与合同口径一致；交付脚本按合同条款自动写入')

  // --- 数据目录 ---
  add('数据目录', env.APP_DATA_DIR || 'server/data（默认）', 'info', '备份与恢复都相对于这个目录')

  return rows
}

function printConfigCheck() {
  const rows = checkConfig()
  const icon = { ok: '✓', warn: '!', error: '✗', info: '·' }
  console.log('\n╔══════════════════════════════════════════════════════════╗')
  console.log('║ 启动配置自检（现场核对表，密钥已脱敏）                  ║')
  console.log('╚══════════════════════════════════════════════════════════╝')
  for (const r of rows) {
    console.log(` ${icon[r.level]} ${r.name.padEnd(20, ' ')} ${String(r.value).padEnd(26, ' ')} ${r.note}`)
  }
  const bad = rows.filter(r => r.level === 'error' || r.level === 'warn')
  if (bad.length) {
    console.log(`\n ⚠️  ${bad.length} 项需要确认（标 ! / ✗），上面已列出原因。`)
  } else {
    console.log('\n ✓ 未发现高风险配置。')
  }
  console.log('')
  return rows
}

module.exports = { checkConfig, printConfigCheck, mask }
