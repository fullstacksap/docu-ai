'use strict'
/**
 * Connection to SAP through a BTP Destination (instead of a URL and password in the settings).
 *
 * Why: a RISE (private cloud) system is usually not reachable from the internet. The BTP Destination service holds the
 * address and login (so no S/4 password in this app's settings), and when the destination's proxy type is "OnPremise"
 * the traffic goes through the Cloud Connector via the BTP Connectivity service.
 *
 * Switch on with  S4_GROW_DESTINATION=<name>  or  S4_RISE_DESTINATION=<name>  (the name of a destination in the subaccount).
 * Needs the services "destination" and "connectivity" bound to the srv module (mta.yaml has them). Read from VCAP_SERVICES.
 *
 * Destination settings that are used: URL, Authentication (NoAuthentication, BasicAuthentication, OAuth2ClientCredentials),
 * ProxyType (Internet or OnPremise), CloudConnectorLocationId, and the additional property sap-client.
 * Not supported: principal propagation (SSO per user): invoices are posted by the technical user of the destination.
 */
const { S4Error } = require('./errors')

const TTL_MS = 4 * 60 * 1000
const found = new Map()   // destination name -> { at, conn }
const tokens = new Map()  // service client id -> { value, expires }

function bound (label, env = process.env) {
  let vcap
  try { vcap = JSON.parse(env.VCAP_SERVICES || '{}') } catch { return null }
  return (vcap[label] || [])[0]?.credentials || null
}

async function token (creds, timeoutMs) {
  const hit = tokens.get(creds.clientid)
  if (hit && Date.now() < hit.expires - 30000) return hit.value
  const url = (creds.token_service_url || creds.url).replace(/\/+$/, '').replace(/\/oauth\/token$/, '') + '/oauth/token'
  let res
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: creds.clientid, client_secret: creds.clientsecret }),
      signal: AbortSignal.timeout(timeoutMs)
    })
  } catch (e) { throw new S4Error(`Could not reach the BTP login service: ${e.cause?.code || e.message}`) }
  if (!res.ok) throw new S4Error(`The BTP login service refused the app (${res.status}). Check that the destination and connectivity services are bound.`)
  const json = await res.json()
  tokens.set(creds.clientid, { value: json.access_token, expires: Date.now() + (json.expires_in || 600) * 1000 })
  return json.access_token
}

/**
 * @returns {Promise<{ baseUrl: string, authorization: string|null, sapClient: string|undefined, dispatcher?: object, headers: object }>}
 */
async function resolve (cfg) {
  const name = cfg.destination
  const hit = found.get(name)
  if (hit && Date.now() - hit.at < TTL_MS) return hit.conn

  const dest = bound('destination')
  if (!dest) throw new S4Error(`Destination "${name}" cannot be read: no destination service is bound to this app.`)
  const bearer = await token(dest, cfg.timeoutMs)
  let res
  try {
    res = await fetch(`${dest.uri.replace(/\/+$/, '')}/destination-configuration/v1/destinations/${encodeURIComponent(name)}`, {
      headers: { Authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(cfg.timeoutMs)
    })
  } catch (e) { throw new S4Error(`Could not reach the BTP destination service: ${e.cause?.code || e.message}`) }
  if (res.status === 404) throw new S4Error(`The destination "${name}" does not exist in this subaccount.`)
  if (!res.ok) throw new S4Error(`The BTP destination service answered ${res.status} for "${name}".`)
  const body = await res.json()
  const c = body.destinationConfiguration || {}
  if (!c.URL) throw new S4Error(`The destination "${name}" has no URL.`)

  const auth = c.Authentication || 'NoAuthentication'
  if (!['NoAuthentication', 'BasicAuthentication', 'OAuth2ClientCredentials'].includes(auth)) {
    throw new S4Error(`The destination "${name}" uses ${auth}, which this app does not support. Use BasicAuthentication or OAuth2ClientCredentials.`)
  }
  let authorization = null
  if (auth !== 'NoAuthentication') {
    const t = (body.authTokens || [])[0]
    if (!t || t.error) throw new S4Error(`The destination service could not get a login for "${name}"${t?.error ? ': ' + t.error : ''}.`)
    authorization = t.http_header?.value || `${t.type} ${t.value}`
  }

  const conn = { baseUrl: c.URL.replace(/\/+$/, ''), authorization, sapClient: c['sap-client'] || undefined, headers: {} }

  if ((c.ProxyType || 'Internet') === 'OnPremise') {
    const con = bound('connectivity')
    if (!con) throw new S4Error(`The destination "${name}" goes through the Cloud Connector, but no connectivity service is bound to this app.`)
    const { ProxyAgent } = require('undici')
    const proxyToken = await token(con, cfg.timeoutMs)
    conn.dispatcher = new ProxyAgent({ uri: `http://${con.onpremise_proxy_host}:${con.onpremise_proxy_http_port}`, token: `Bearer ${proxyToken}` })
    if (c.CloudConnectorLocationId) conn.headers['SAP-Connectivity-SCC-Location_ID'] = c.CloudConnectorLocationId
  }

  // the proxy token is short-lived: keep the cached connection only for a few minutes
  found.set(name, { at: Date.now(), conn })
  return conn
}

const forget = () => { found.clear(); tokens.clear() }

module.exports = { resolve, forget }
