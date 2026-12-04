'use strict'

/**
 * memory API —— 把服务端 /api/memory* 收敛成 SDK 方法。
 *
 * 设计要点：
 *  ① 身份只由 client 的 auth 决定，不接受 options.userId —— 与服务端「身份只认 req.user」的铁律一致；
 *  ② 写入走服务端 judge 判定（去重/冲突取代），SDK 不做任何本地去重，避免和引擎行为分叉；
 *  ③ 导出返回原始 JSON，调用方自己落盘，SDK 不碰文件系统；
 *  ④ options.memoryUserId：管理员（admin API Key / admin session）可指定记忆归属的终端用户，
 *     用于客户系统替终端用户管理记忆（写规则 / 离职清理）。服务端三重校验：
 *     非 admin 忽略、目标用户必须存在、非法值回落调用方本人——SDK 只透传，不做本地放行。
 */

/**
 * 把 options.memoryUserId 组装进请求参数：GET/DELETE 走 query，POST/PATCH 走 body。
 * @returns {{query?: string, body?: object}}
 */
function withMemoryUserId(options, body) {
  const id = options && options.memoryUserId
  const out = {}
  if (id && typeof id === 'string') out.query = `memoryUserId=${encodeURIComponent(id)}`
  if (body !== undefined) {
    out.body = { ...body }
    if (id && typeof id === 'string') out.body.memoryUserId = id
  }
  return out
}

function createMemoryApi(http, config, auth) {
  function callAuth(options) {
    if (!options || !options.auth) return auth
    const { resolveAuth } = require('../auth/index.cjs')
    return resolveAuth(options.auth, http)
  }

  return {
    /** 列出当前有效记忆（未被取代的）。admin 可传 options.memoryUserId 查看终端用户的记忆池 */
    list: (options = {}) => {
      const p = withMemoryUserId(options)
      return http.request(`/api/memory${p.query ? '?' + p.query : ''}`, { auth: callAuth(options), retry: false })
    },

    /** 统计：分层分布 / 容量 / 衰减档 */
    stats: (options = {}) => {
      const p = withMemoryUserId(options)
      return http.request(`/api/memory/stats${p.query ? '?' + p.query : ''}`, { auth: callAuth(options), retry: false })
    },

    /**
     * 手动写入一条事实。服务端 judge 会自动去重、判冲突并取代旧记忆。
     * @param {string} content 一句话事实（≤200 字）
     * @param {object} [options] auth / memoryUserId（仅 admin 生效）
     */
    add: (content, options = {}) => {
      const p = withMemoryUserId(options, { content: String(content || '').trim() })
      return http.request('/api/memory', { method: 'POST', auth: callAuth(options), retry: false, body: p.body })
    },

    /** 修改一条记忆（内容 / 重要性 / 分类） */
    update: (id, patch = {}, options = {}) => {
      const p = withMemoryUserId(options, patch)
      return http.request(`/api/memory/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        auth: callAuth(options),
        retry: false,
        body: p.body
      })
    },

    /** 删除一条记忆（同时清向量索引）。admin 可传 options.memoryUserId 删终端用户的记忆 */
    remove: (id, options = {}) => {
      const p = withMemoryUserId(options)
      return http.request(`/api/memory/${encodeURIComponent(id)}${p.query ? '?' + p.query : ''}`, {
        method: 'DELETE',
        auth: callAuth(options),
        retry: false
      })
    },

    /**
     * 一键清空全部记忆（不可逆，服务端要求显式 confirm）。
     * 合规删除闭环：个保法/PIPL 的删除权需要能一次行权。admin 可指定终端用户。
     */
    clearAll: (options = {}) => {
      const p = withMemoryUserId(options)
      const query = ['confirm=yes', p.query].filter(Boolean).join('&')
      return http.request(`/api/memory/all?${query}`, {
        method: 'DELETE',
        auth: callAuth(options),
        retry: false
      })
    },

    /** 被取代的历史记忆链 */
    history: (options = {}) => {
      const p = withMemoryUserId(options)
      return http.request(`/api/memory/history${p.query ? '?' + p.query : ''}`, { auth: callAuth(options), retry: false })
    },

    /** 导出全部记忆（含历史），用于换部署迁移 */
    export: (options = {}) => {
      const p = withMemoryUserId(options)
      return http.request(`/api/memory/export${p.query ? '?' + p.query : ''}`, { auth: callAuth(options), retry: false })
    },

    /** 重建向量索引（存量记忆补建） */
    reindex: (options = {}) => {
      const p = withMemoryUserId(options, {})
      return http.request('/api/memory/reindex', { method: 'POST', auth: callAuth(options), retry: false, body: p.body })
    }
  }
}

module.exports = { createMemoryApi }
