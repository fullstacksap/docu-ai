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
  if (require('./lib/llm-client').mode() === 'mock') log.info('Ask AI has no AI model (no LLM_API_KEY): it answers a fixed set of questions from the documents (srv/lib/ask-rules.js).')
})

module.exports = cds.server
