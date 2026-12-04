/**
 * modules/deps.js —— 依赖复用入口。
 * demo 不自带 node_modules：用 createRequire 直接复用 ../../server/node_modules
 * （express / zod / @modelcontextprotocol/sdk），不用额外 npm install。
 */
const path = require('node:path')
const { createRequire } = require('node:module')

const requireFromServer = createRequire(path.join(__dirname, '../../../server/package.json'))

module.exports = { requireFromServer }
