'use strict'
/**
 * Secrets and settings in Cloud Foundry.
 *
 * Locally the app reads a .env file (git-ignored). A .env file is NOT part of the deployed app, so in CF the same
 * variables come from a user-provided service that is bound to the srv module (see mta.yaml). Create it once:
 *
 *   cf cups doc-extractor-config -p '{"DOX_URL":"...","DOX_TOKEN_URL":"...","DOX_CLIENT_ID":"...","DOX_CLIENT_SECRET":"...","LLM_API_KEY":"..."}'
 *   (change later with: cf uups doc-extractor-config -p '{...}' and restart)
 *
 * Every key in its credentials becomes an environment variable, unless that variable is already set
 * (a real environment variable always wins, so `cf set-env` still works for a quick override).
 */
const SERVICE_NAME = process.env.CONFIG_SERVICE_NAME || 'doc-extractor-config'

function loadBoundEnv (env = process.env) {
  let vcap
  try { vcap = JSON.parse(env.VCAP_SERVICES || '{}') } catch { return [] }
  const bound = (vcap['user-provided'] || []).find(s => s.name === SERVICE_NAME)
  if (!bound) return []
  const applied = []
  for (const [key, value] of Object.entries(bound.credentials || {})) {
    if (env[key] !== undefined || value === null || typeof value === 'object') continue
    env[key] = String(value)
    applied.push(key)
  }
  return applied
}

module.exports = { loadBoundEnv, SERVICE_NAME }
