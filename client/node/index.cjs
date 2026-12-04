'use strict'

const { createAiClient } = require('./src/client.cjs')
const { AiClientError } = require('./src/core/errors.cjs')
const { verifySignature, hmacHex } = require('./src/core/signature.cjs')
const { signTicket, buildTicket } = require('./src/sso/ticket.cjs')

module.exports = {
  createAiClient,
  AiClientError,
  verifySignature,
  hmacHex,
  signTicket,
  buildTicket
}
