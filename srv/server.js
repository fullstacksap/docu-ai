'use strict'
const cds = require('@sap/cds')
const { loadBoundEnv, SERVICE_NAME } = require('./lib/bind-env')

// Must run before any module reads process.env (dox.js and llm-client.js read it on every call, so this is early enough).
const applied = loadBoundEnv()
if (applied.length) cds.log('config').info(`settings from service ${SERVICE_NAME}: ${applied.join(', ')}`)

// A production deployment that silently runs on sample data is a mistake worth shouting about.
cds.on('served', () => {
  if (process.env.NODE_ENV !== 'production') return
  const log = cds.log('config')
  if (require('./lib/dox').mode() === 'mock') log.warn('DOX is in MOCK mode: every upload returns the SAP sample invoice. Set DOX_URL, DOX_TOKEN_URL, DOX_CLIENT_ID, DOX_CLIENT_SECRET.')
  if (require('./lib/llm-client').mode() === 'mock') log.warn('Ask AI is in MOCK mode (no LLM_API_KEY): answers are canned.')
})

module.exports = cds.server
