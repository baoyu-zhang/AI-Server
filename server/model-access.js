/**
 * server/model-access.js —— 当前租户的模型白名单
 *
 * 从 index.js 抽出（原 54~65 行）。原来 /api/models、/agui、/v1 三处都要用这个函数，
 * 但只有入口文件里有一份定义，路由拆出去后要么重复写三遍，要么反向 require 入口。
 * 独立成模块后，三个消费方各 require 一次，口径仍然只有一处。
 */
const tenant = require('./tenant')

function tenantAllowedModels() {
  try {
    return tenant.getTenantAllowedModels(tenant.getTenantId())
  } catch {
    return [] // 注册表异常时宁可不限制（回落平台默认行为），也不能把所有人挡死
  }
}

module.exports = { tenantAllowedModels }
