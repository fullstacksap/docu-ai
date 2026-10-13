'use strict'
/**
 * Checks your DOX connection without running the app:
 *   1. the .env values are filled in
 *   2. the login (token) works
 *   3. the API answers (lists the existing jobs)
 *
 *   npm run check:dox
 */
const cds = require('@sap/cds')
cds.env // makes CAP read the .env file
const env = process.env

// Node's "fetch failed" hides the real reason in e.cause (DNS error, certificate error, refused ...)
const why = e => {
  const c = e.cause || {}
  const hints = {
    ENOTFOUND: 'the host name does not exist or is blocked (check DOX_URL for typos; a company proxy/DNS may block it)',
    ECONNREFUSED: 'the connection was refused',
    ETIMEDOUT: 'the connection timed out (a firewall or proxy may be blocking it)',
    UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'certificate not trusted (company HTTPS inspection: set NODE_EXTRA_CA_CERTS)',
    SELF_SIGNED_CERT_IN_CHAIN: 'certificate not trusted (company HTTPS inspection: set NODE_EXTRA_CA_CERTS)',
    UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'certificate not trusted (company HTTPS inspection: set NODE_EXTRA_CA_CERTS)',
    CERT_HAS_EXPIRED: 'a certificate has expired'
  }
  return `${e.message}${c.code ? ' [' + c.code + ']' : ''}${c.message && c.message !== e.message ? ' ' + c.message : ''}` +
    (hints[c.code] ? '\n        -> ' + hints[c.code] : '')
}
const fail = msg => { console.error('FAIL  ' + msg); process.exit(1) }
const ok = msg => console.log('PASS  ' + msg)

;(async () => {
  const missing = ['DOX_URL', 'DOX_TOKEN_URL', 'DOX_CLIENT_ID', 'DOX_CLIENT_SECRET'].filter(k => !env[k]?.trim())
  if (missing.length) fail(`Missing in .env: ${missing.join(', ')}. Is the file named .env (not .env.example) and in the project root?`)
  if (/[<>]/.test(env.DOX_URL + env.DOX_TOKEN_URL)) fail('DOX_URL or DOX_TOKEN_URL still contains a <placeholder>. Put your real addresses in.')
  if (env.DOX_MODE && !['mock', 'real'].includes(env.DOX_MODE)) fail(`DOX_MODE must be empty, "mock" or "real", but it is "${env.DOX_MODE}".`)
  if (env.DOX_MODE === 'mock') fail('DOX_MODE=mock forces mock mode. Leave it empty.')
  ok('.env values are filled in')

  let token
  try {
    const res = await fetch(env.DOX_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.DOX_CLIENT_ID, client_secret: env.DOX_CLIENT_SECRET })
    })
    if (!res.ok) {
      const hint = res.status === 401 ? ' (wrong client ID or secret, check for a stray space or a missing character)' : ''
      fail(`Login failed: HTTP ${res.status}${hint}`)
    }
    token = (await res.json()).access_token
    if (!token) fail('Login answered but gave no token')
    ok(`login works (token of ${token.length} characters received)`)
  } catch (e) {
    fail('Could not reach the token URL: ' + why(e))
  }

  try {
    const res = await fetch(env.DOX_URL.replace(/\/$/, '') + '/document/jobs', { headers: { Authorization: 'Bearer ' + token } })
    if (!res.ok) fail(`API call failed: HTTP ${res.status}. Check DOX_URL.`)
    const { results = [] } = await res.json()
    ok(`API answers: ${results.length} existing job(s)`)
    for (const j of results.slice(0, 3)) console.log(`        - ${j.fileName}  ${j.status}  ${j.documentType}`)
  } catch (e) {
    fail('Could not reach the DOX API: ' + why(e) + '\n        host: ' + new URL(env.DOX_URL).host)
  }

  console.log('\nConnection looks good. Start the app with npm start and upload the SAP sample PDF.')
})()
