'use strict'
/**
 * Small OData V2 client for SAP S/4HANA (Grow = public cloud, RISE = private cloud).
 * APIs listed in REMOTE go through CAP remote services; the others still use fetch while they are moved one at a time.
 * Handles: basic or OAuth client-credentials login, the CSRF token POST needs, JSON, timeouts, and SAP's error format.
 * Also handled: BTP Destination and Cloud Connector (srv/lib/destination.js), for a system that is not reachable from the internet.
 */
const SERVICES = {
  invoice: '/sap/opu/odata/sap/API_SUPPLIERINVOICE_PROCESS_SRV',
  partner: '/sap/opu/odata/sap/API_BUSINESS_PARTNER',
  order: '/sap/opu/odata/sap/API_PURCHASEORDER_PROCESS_SRV',
  salesOrder: '/sap/opu/odata/sap/API_SALES_ORDER_SRV',
  billing: '/sap/opu/odata/sap/API_BILLING_DOCUMENT_SRV'
}

const { AsyncLocalStorage } = require('node:async_hooks')
const cds = require('@sap/cds')
const { S4Error } = require('./errors')
const destination = require('./destination')

const tokens = new Map() // target -> { value, expires }

async function authorization (cfg) {
  if (cfg.tokenUrl) {
    const cached = tokens.get(cfg.target)
    if (cached && Date.now() < cached.expires - 30000) return cached.value
    let res
    try {
      res = await fetch(cfg.tokenUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'client_credentials', client_id: cfg.clientId, client_secret: cfg.clientSecret }),
        signal: AbortSignal.timeout(cfg.timeoutMs)
      })
    } catch (e) { throw new S4Error(`Could not reach the SAP login service: ${e.message}`) }
    if (!res.ok) throw new S4Error(`SAP login failed (${res.status}). Check the client id and secret of the communication arrangement.`, { status: res.status })
    const json = await res.json()
    const value = `Bearer ${json.access_token}`
    tokens.set(cfg.target, { value, expires: Date.now() + (json.expires_in || 600) * 1000 })
    return value
  }
  return 'Basic ' + Buffer.from(`${cfg.user}:${cfg.password}`).toString('base64')
}

// SAP's error body: { error: { message: { value }, innererror: { errordetails: [{ message, severity }] } } }
function failureFrom (status, json) {
  let message = json?.error?.message?.value || ''
  const details = (json?.error?.innererror?.errordetails || [])
    .filter(d => d.message && d.message !== message && (d.severity === 'error' || !d.severity))
    .map(d => d.message)
  if (details.length) message += ' ' + [...new Set(details)].slice(0, 3).join(' ')
  if (status === 401) message = 'SAP did not accept the login. Check the communication user or client credentials.'
  else if (status === 403) message = 'SAP refused access. Check that the communication arrangement includes this API and the user may use it.'
  return new S4Error((message || `SAP answered ${status}`).trim(), { status, code: json?.error?.code })
}

async function failure (res) {
  let json
  try { json = await res.json() } catch { /* not JSON */ }
  return failureFrom(res.status, json)
}

// Where to connect and how to log in: from a BTP destination (S4_<target>_DESTINATION) or from the plain settings.
async function connection (cfg) {
  if (cfg.destination) {
    const c = await destination.resolve(cfg)
    return { baseUrl: c.baseUrl, authorization: c.authorization, sapClient: cfg.sapClient || c.sapClient, dispatcher: c.dispatcher, extra: c.headers }
  }
  return { baseUrl: cfg.url, authorization: await authorization(cfg), sapClient: cfg.sapClient, extra: {} }
}

async function send (cfg, method, url, { headers = {}, body } = {}) {
  const sep = url.includes('?') ? '&' : '?'
  try {
    const conn = await connection(cfg)
    const full = conn.baseUrl + url + (conn.sapClient ? `${sep}sap-client=${encodeURIComponent(conn.sapClient)}` : '')
    return await fetch(full, {
      method,
      headers: { ...(conn.authorization ? { Authorization: conn.authorization } : {}), Accept: 'application/json', ...conn.extra, ...headers },
      body,
      dispatcher: conn.dispatcher,
      signal: AbortSignal.timeout(cfg.timeoutMs)
    })
  } catch (e) {
    if (e instanceof S4Error) throw e
    throw new S4Error(`Could not reach SAP (${cfg.target}): ${e.cause?.code || e.message}`)
  }
}

// ---- CAP remote services ------------------------------------------------------------------------
// Each target keeps its own connection, so the system still comes from cfg, as before.
// Targets with a URL and basic login, and destination targets (through the SAP Cloud SDK), use them. OAuth targets
// (cfg.tokenUrl) stay on fetch.
const REMOTE = { order: 'API_PURCHASEORDER_PROCESS_SRV', billing: 'API_BILLING_DOCUMENT_SRV', salesOrder: 'API_SALES_ORDER_SRV', partner: 'API_BUSINESS_PARTNER', invoice: 'API_SUPPLIERINVOICE_PROCESS_SRV' }
const remotes = new Map()
const viaRemote = (cfg, service) => !!REMOTE[service] && !cfg.tokenUrl
// SAP is always called as the destination's technical user, never with the logged-in user's token (see destination.js)
const AS_TECHNICAL_USER = { jwt: null, selectionStrategy: 'alwaysProvider', useCache: true }

function remote (cfg, service) {
  // changed connection settings (a new password, another URL) make a new connection
  const key = JSON.stringify([cfg.target, service, cfg.destination, cfg.url, cfg.user, cfg.password, cfg.timeoutMs])
  if (!remotes.has(key)) {
    const where = cfg.destination
      ? { destination: cfg.destination, path: SERVICES[service] }
      : { url: cfg.url + SERVICES[service], authentication: 'BasicAuthentication', username: cfg.user, password: cfg.password }
    remotes.set(key, cds.connect.to(REMOTE[service], {
      kind: 'odata-v2',
      credentials: { ...where, requestTimeout: cfg.timeoutMs },
      ...(cfg.destination ? { destinationOptions: AS_TECHNICAL_USER } : {})
    }))
  }
  return remotes.get(key)
}

// CAP's remote client logs every failed request as a warning, with two stack traces and the whole request, before
// this file can say that the 404 of an allowNotFound read is an answer ("SAP has no such record"), not a failure.
// For that one warning the log becomes one line. Every other warning of the remote client stays as CAP writes it.
const expected404 = new AsyncLocalStorage() // holds what is being read, only while an allowNotFound read is running
let quietInstalled = false
function quietExpected404 () {
  if (quietInstalled) return
  quietInstalled = true
  cds.log('remote').setFormat((label, level, ...args) => {
    const reading = expected404.getStore()
    if (reading && args.length === 1 && args[0]?.reason?.response?.status === 404) args = [`${reading}: SAP has no such record (404)`]
    return cds.log.format(label, level, ...args)
  })
}

async function sendViaRemote (cfg, service, method, path, { data, headers = {}, allowNotFound = false } = {}) {
  const sep = path.includes('?') ? '&' : '?'
  // destination.js still looks at the destination first: its plain-language problems (does not exist, unsupported login,
  // no connectivity service) and the destination's sap-client stay as they were. Cached, so this is no extra call.
  const resolved = cfg.destination ? await destination.resolve(cfg) : null
  const sapClient = cfg.sapClient || resolved?.sapClient
  const full = path + (sapClient ? `${sep}sap-client=${encodeURIComponent(sapClient)}` : '')
  // A write uses the query form on purpose: with { path } CAP finds the imported entity and "converts" the body,
  // which turns the /Date(ms)/ values the mappers already wrote into /Date(NaN)/.
  const request = data ? { query: `${method} ${full}`, data } : { method, path: full }
  try {
    const srv = await remote(cfg, service)
    // the Cloud SDK also sends the destination's sap-client as a header: it must agree with the URL
    const client = cfg.destination && sapClient ? { 'sap-client': sapClient } : {}
    const send = () => srv.send({ ...request, headers: { accept: 'application/json', ...client, ...headers } })
    if (!allowNotFound) return await send()
    quietExpected404() // here, not when this file loads: by now CAP has read its log settings and will not reset the format
    return await expected404.run(`${method} ${REMOTE[service]}${path.split('?')[0]} (${cfg.target})`, send)
  } catch (e) {
    const res = e.reason?.response
    if (!res?.status) {
      // same words as the fetch client, and the SDK's own timeout text would show the SAP URL to the user
      const why = /ran into a timeout/.test(e.message) ? 'The operation was aborted due to timeout' : e.reason?.code || e.code || e.message
      throw new S4Error(`Could not reach SAP (${cfg.target}): ${why}`)
    }
    if (res.status === 404 && allowNotFound) return null
    throw failureFrom(res.status, res.body)
  }
}

const unwrap = json => json?.d?.results ?? json?.d ?? json

/** GET. Returns the rows (array) or the single entity; null for 404 when allowNotFound. */
async function get (cfg, service, path, { allowNotFound = false } = {}) {
  if (viaRemote(cfg, service)) return sendViaRemote(cfg, service, 'GET', path, { allowNotFound })
  const res = await send(cfg, 'GET', SERVICES[service] + path)
  if (res.status === 404 && allowNotFound) return null
  if (!res.ok) throw await failure(res)
  return unwrap(await res.json())
}

/** POST with the CSRF token SAP asks for. Returns the created entity. */
async function post (cfg, service, path, data) {
  const base = SERVICES[service]
  const head = await send(cfg, 'GET', base + '/', { headers: { 'x-csrf-token': 'fetch' } })
  if (!head.ok) throw await failure(head)
  const token = head.headers.get('x-csrf-token')
  const cookie = (head.headers.getSetCookie ? head.headers.getSetCookie() : []).map(c => c.split(';')[0]).join('; ')
  const headers = { 'Content-Type': 'application/json', ...(token ? { 'x-csrf-token': token } : {}), ...(cookie ? { Cookie: cookie } : {}) }
  if (viaRemote(cfg, service)) return sendViaRemote(cfg, service, 'POST', path, { data, headers })
  const res = await send(cfg, 'POST', base + path, { headers, body: JSON.stringify(data) })
  if (!res.ok) throw await failure(res)
  return unwrap(await res.json())
}

/**
 * A SOAP call (the Journal Entry APIs have no OData version). Returns { status, text }.
 * SAP answers a fault with HTTP 500 and <faultstring>; that becomes an S4Error with SAP's text.
 */
async function soap (cfg, path, xml) {
  const res = await send(cfg, 'POST', path, { headers: { 'Content-Type': 'text/xml; charset=utf-8', Accept: 'text/xml' }, body: xml })
  const text = await res.text().catch(() => '')
  if (res.status === 401) throw new S4Error('SAP did not accept the login. Check the communication user or client credentials.', { status: 401 })
  if (res.status === 403) throw new S4Error('SAP refused access. Check that the communication arrangement (SAP_COM_0002) includes this service and the user may use it.', { status: 403 })
  if (res.status === 404) throw new S4Error(`SAP has no service at ${path}. Compare the path with the service URL in the SAP_COM_0002 communication arrangement.`, { status: 404 })
  if (!res.ok) {
    const fault = /<faultstring[^>]*>([\s\S]*?)<\/faultstring>/.exec(text)
    throw new S4Error((fault ? xmlText(fault[1]) : `SAP answered ${res.status}`).trim(), { status: res.status })
  }
  return { status: res.status, text }
}

const xmlText = s => String(s).replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim()

/** The service description, used by `npm run check:s4` to confirm the names this app sends exist. */
async function metadata (cfg, service) {
  const res = await send(cfg, 'GET', SERVICES[service] + '/$metadata', { headers: { Accept: 'application/xml' } })
  if (!res.ok) throw await failure(res)
  return res.text()
}

const esc = s => String(s).replace(/'/g, "''")

module.exports = { S4Error, SERVICES, get, post, soap, metadata, esc, xmlText }
