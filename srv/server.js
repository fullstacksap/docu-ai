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
  const strict = require('./lib/strict').on()
  if (strict && require('./lib/dox').mode() === 'mock') log.error('STRICT_MODE: DOX is not configured, extraction will be refused.')
  if (strict && require('./lib/s4-config').mode() === 'mock') log.error('STRICT_MODE: no SAP Grow/RISE system is configured, submit will be refused.')
  if (strict) log.info('STRICT_MODE is on: no sample data, no fake submit.')
  if (require('./lib/dox').mode() === 'replay') log.warn('DOX is in REPLAY mode: no DOX call, only the recorded sample files (test-data/dox-replay) can be extracted. Remove DOX_MODE=replay to use DOX again.')
  if (require('./lib/dox').mode() === 'mock') log.warn('DOX is in MOCK mode: every upload returns the SAP sample invoice. Set DOX_URL, DOX_TOKEN_URL, DOX_CLIENT_ID, DOX_CLIENT_SECRET.')
  const llm = require('./lib/llm-client')
  // the key itself is never logged, only that one is set
  if (llm.ignoredKey()) log.warn('STRICT_MODE: LLM_API_KEY is set but NOT used. On this system only an AI model on SAP AI Core is used (AICORE_* settings); an external key is for local development.')
  if (llm.mode() === 'mock') log.info('No AI model is configured: Ask AI answers a fixed set of questions from the documents (srv/lib/ask-rules.js), and the document type is decided by rules alone.')
  else log.info(`AI model: ${llm.provider() === 'aicore' ? 'SAP AI Core (our own deployment)' : 'an external OpenAI-compatible service (LLM_API_KEY)'}.`)
})

module.exports = cds.server
