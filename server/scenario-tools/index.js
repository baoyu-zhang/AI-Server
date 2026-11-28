/**
 * 场景工具插件加载器。
 *
 * ===== 为什么要有这一层 =====
 *
 * 业务场景的工具不该写死在 index.js 里。index.js 是全项目最大的文件（近 2900 行），
 * 改它的风险最高——它同时承载 HTTP 路由、AG-UI 事件流、审批中断恢复、工具裁剪。
 * 把业务工具抽出去之后，新增一个场景不用碰 index.js。
 *
 * ===== 加载策略 =====
 *
 * 插件按 id 命名，放在同目录下 scenario-tools/<id>.js。
 * 只加载「当前生效场景」的那一个——不是全部加载。
 * 原因：不同场景的工具依赖不同的领域模块（招聘要 candidates-store，合同要别的），
 * 全部加载会让没装的依赖直接启动失败。惰性按需加载是唯一安全的做法。
 *
 * 未注册的场景 id → 回落默认场景，并打警告（不抛异常：场景配错不该让服务起不来）。
 */

const { getScenario, SCENARIOS } = require('../scenario-registry')

/**
 * 载入指定场景的工具插件。
 * @param {string} [scenarioId] 场景 id，不传则取当前生效场景
 * @returns {{id: string, label: string, serverTools: Function, approvalTools: Function, approvalMessage: Function}|null}
 */
function loadScenarioPlugin(scenarioId) {
  const scenario = scenarioId ? SCENARIOS[scenarioId] : getScenario()
  if (!scenario) return null

  try {
    // 用字符串拼路径而不是静态 require：静态 require 会让打包器/静态分析把
    // 所有插件都算进依赖图，缺一个依赖就整体构建失败。
    // 两种布局都支持：<id>.js（单文件插件）与 <id>/index.js（带附属模块的插件）。
    // 合同场景就是后者——它除了工具定义，还有 score-contract.js 和 contracts-store.js 两个附属模块。
    let plugin
    try {
      plugin = require(`./${scenario.id}`)
    } catch (dirErr) {
      if (dirErr.code !== 'MODULE_NOT_FOUND') throw dirErr
      plugin = require(`./${scenario.id}/index.js`)
    }
    if (!plugin || !plugin.serverTools) {
      console.warn(`[scenario] 插件 ${scenario.id} 缺少 serverTools，跳过该场景的业务工具`)
      return null
    }
    return plugin
  } catch (err) {
    console.error(`[scenario] 加载插件 ${scenario.id} 失败：`, err.message)
    return null
  }
}

module.exports = { loadScenarioPlugin }
