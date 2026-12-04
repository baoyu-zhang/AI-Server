'use strict'

const crypto = require('node:crypto')
const { AiClientError } = require('./errors.cjs')

function toBuffer(value) {
  if (Buffer.isBuffer(value)) return value
  if (typeof value === 'string') return Buffer.from(value, 'utf8')
  if (value instanceof Uint8Array) return Buffer.from(value)
  throw new AiClientError('body 必须是 string / Buffer / Uint8Array', { code: 'INVALID_BODY' })
}

function hmacHex(rawBody, secret) {
  return crypto.createHmac('sha256', secret).update(toBuffer(rawBody)).digest('hex')
}

function verifySignature(rawBody, signatureHeader, secret) {
  if (!secret) throw new AiClientError('缺少验签密钥 secret', { code: 'MISSING_SECRET' })
  const expected = 'sha256=' + hmacHex(rawBody, secret)
  const actual = String(signatureHeader || '')
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(actual, 'utf8')
  return a.length === b.length && crypto.timingSafeEqual(a, b)
}

function assertSignature(rawBody, signatureHeader, secret) {
  if (!verifySignature(rawBody, signatureHeader, secret)) {
    throw new AiClientError('签名校验失败：请确认 secret 与原始请求体', {
      code: 'INVALID_SIGNATURE',
      status: 401
    })
  }
  return true
}

function parseSignedJson(rawBody, signatureHeader, secret) {
  assertSignature(rawBody, signatureHeader, secret)
  try {
    return JSON.parse(toBuffer(rawBody).toString('utf8'))
  } catch (err) {
    throw new AiClientError('请求体不是合法 JSON', { code: 'INVALID_JSON', details: err.message })
  }
}

module.exports = { hmacHex, verifySignature, assertSignature, parseSignedJson }
