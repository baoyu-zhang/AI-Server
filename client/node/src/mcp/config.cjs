'use strict'

function createMcpApi(http, config) {
  function configObject(options = {}) {
    const source = { ...(config.mcp || {}), ...options }
    return {
      name: source.name || 'our-system',
      transport: source.transport || 'http',
      url: source.url,
      headers: source.headers || {},
      enabled: source.enabled !== false,
      requireApproval: source.requireApproval ?? 'auto',
      allowTools: source.allowTools || []
    }
  }

  function configFragment(options = {}) {
    return JSON.stringify([configObject(options)])
  }

  function envLine(options = {}) {
    return `MCP_SERVERS=${configFragment(options)}`
  }

  async function check(auth) {
    return http.request('/api/mcp', { method: 'GET', auth, retry: false })
  }

  return { configObject, configFragment, envLine, check }
}

module.exports = { createMcpApi }
