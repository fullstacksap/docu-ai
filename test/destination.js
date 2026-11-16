'use strict'
/**
 * SAP through a BTP destination, against fakes: a destination service, a connectivity proxy (Cloud Connector path) and the fake SAP.
 *   npm run test:destination
 */
const http = require('http')
const net = require('net')
const fake = require('./fake-s4')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const rejects = async p => { try { await p; return null } catch (e) { return e.message } }
const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)))
// JWT-shaped like the real token service's: the Cloud SDK reads the tenant from it
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url')
const serviceToken = n => `${b64({ alg: 'none' })}.${b64({ zid: 'provider', iss: 'http://provider.localhost/oauth/token', ext_attr: { zdn: 'provider' }, exp: Math.floor(Date.now() / 1000) + 3600, jti: `t${n}` })}.x`
const BEARER = /^Bearer [\w-]+\.[\w-]+\.x$/

;(async () => {
  const sap = await fake.start({ user: 'comm', password: 'secret' })

  // fake destination + token service (one server: /oauth/token and /destination-configuration/v1/destinations/<name>)
  const destinations = {}
  const seen = { destCalls: 0, tokenCalls: 0 }
  const destServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url.startsWith('/oauth/token')) { seen.tokenCalls++; return res.end(JSON.stringify({ access_token: serviceToken(seen.tokenCalls), token_type: 'bearer', expires_in: 3600 })) }
    if (/(subaccount|instance)Destinations/.test(req.url)) return res.end(JSON.stringify(Object.values(destinations).map(d => d.destinationConfiguration)))
    const name = decodeURIComponent(req.url.split('?')[0].split('/').pop())
    seen.destCalls++
    seen.destAuth = req.headers.authorization
    if (!destinations[name]) { res.statusCode = 404; return res.end('{}') }
    res.end(JSON.stringify({ owner: { SubaccountId: 'sub', InstanceId: null }, ...destinations[name] }))   // like the real service: the Cloud SDK needs owner
  })
  const destPort = await listen(destServer)

  // fake Cloud Connector proxy: accepts CONNECT, remembers the Proxy-Authorization header, pipes to the target
  // also a plain forward proxy, as the real connectivity proxy is: the Cloud SDK sends http:// requests that way
  const proxied = { connects: [], auth: null }
  const proxy = http.createServer((req, res) => {
    proxied.connects.push(req.url); proxied.auth = req.headers['proxy-authorization']
    const u = new URL(req.url)
    const up = http.request({ host: u.hostname, port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
    up.on('error', () => res.destroy())
    req.pipe(up)
  })
  proxy.on('connect', (req, clientSocket, head) => {
    proxied.connects.push(req.url); proxied.auth = req.headers['proxy-authorization']
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => { clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); upstream.pipe(clientSocket); clientSocket.pipe(upstream) })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  const proxyPort = await listen(proxy)

  process.env.VCAP_SERVICES = JSON.stringify({
    destination: [{ name: 'dest', label: 'destination', tags: ['destination'], credentials: { clientid: 'dc', clientsecret: 'ds', url: `http://127.0.0.1:${destPort}`, uri: `http://127.0.0.1:${destPort}`, identityzone: 'provider', tenantid: 'provider' } }],
    connectivity: [{ name: 'conn', label: 'connectivity', tags: ['connectivity'], credentials: { clientid: 'cc', clientsecret: 'cs', url: `http://127.0.0.1:${destPort}`, onpremise_proxy_host: '127.0.0.1', onpremise_proxy_http_port: String(proxyPort), onpremise_proxy_port: String(proxyPort), identityzone: 'provider', tenantid: 'provider' } }],
    xsuaa: [{ name: 'auth', label: 'xsuaa', tags: ['xsuaa'], credentials: { clientid: 'xc', clientsecret: 'xs', url: `http://127.0.0.1:${destPort}`, xsappname: 'app', identityzone: 'provider', tenantid: 'provider', uaadomain: 'localhost' } }]
  })
  const basic = 'Basic ' + Buffer.from('comm:secret').toString('base64')
  destinations['s4-internet'] = { destinationConfiguration: { Name: 's4-internet', Type: 'HTTP', User: 'comm', Password: 'secret', URL: sap.url + '/', Authentication: 'BasicAuthentication', ProxyType: 'Internet' }, authTokens: [{ type: 'Basic', value: 'x', http_header: { key: 'Authorization', value: basic } }] }
  destinations['s4-onprem'] = { destinationConfiguration: { Name: 's4-onprem', Type: 'HTTP', User: 'comm', Password: 'secret', URL: sap.url, Authentication: 'BasicAuthentication', ProxyType: 'OnPremise', CloudConnectorLocationId: 'LOC1', 'sap-client': '100' }, authTokens: [{ type: 'Basic', value: 'x', http_header: { key: 'Authorization', value: basic } }] }
  destinations['s4-sso'] = { destinationConfiguration: { Name: 's4-sso', Type: 'HTTP', URL: sap.url, Authentication: 'PrincipalPropagation' } }
  destinations['s4-badlogin'] = { destinationConfiguration: { Name: 's4-badlogin', Type: 'HTTP', URL: sap.url, Authentication: 'BasicAuthentication' }, authTokens: [{ type: 'Basic', error: 'no password stored' }] }

  const cfgOf = require('../srv/lib/s4-config')
  const client = require('../srv/lib/s4-client')
  const dest = require('../srv/lib/destination')
  const lookup = require('../srv/lib/s4-lookup')

  // settings
  const env = { S4_RISE_DESTINATION: 's4-onprem' }
  check('a destination alone counts as connected (real mode, RISE only)', cfgOf.mode(env) === 'real' && cfgOf.forcedTarget(env) === 'RISE')
  check('nothing set is still mock', cfgOf.mode({}) === 'mock')

  // internet destination
  const cfg1 = cfgOf.settings('Grow', { S4_GROW_DESTINATION: 's4-internet' })
  const v = await lookup.findVendors(cfg1, 'TS SUPPLY ENTERPRISE')
  check('reads SAP through an Internet destination (URL and login come from it)', v.length === 1 && v[0].supplier === '100001', JSON.stringify(v))
  check('the destination service was called with its own bearer token', BEARER.test(seen.destAuth || ''), seen.destAuth)
  check('no proxy used for an Internet destination', proxied.connects.length === 0)
  const before = seen.destCalls
  await client.get(cfg1, 'partner', "/A_Supplier?$top=1")
  check('the destination is cached for a few minutes', seen.destCalls === before, `calls ${before} -> ${seen.destCalls}`)

  // on-premise destination through the Cloud Connector proxy
  const cfg2 = cfgOf.settings('RISE', env)
  const rows = await lookup.findVendors(cfg2, 'Other Vendor')
  check('reads SAP through the Cloud Connector proxy', rows.length === 1 && rows[0].supplier === '100005', JSON.stringify(rows))
  check('the proxy got a CONNECT and the connectivity bearer token', proxied.connects.length >= 1 && BEARER.test(proxied.auth || ''), `${proxied.connects} ${proxied.auth}`)
  const last = sap.state.requests[sap.state.requests.length - 1]
  check('sap-client from the destination is added to the request', /sap-client=100/.test(last.query || ''), last.query)

  // destination targets use the same CAP remote services as URL targets (through the SAP Cloud SDK)
  const connectsBefore = proxied.connects.length
  const po = await lookup.getPurchaseOrder(cfg2, '4100000189')
  const poReq = sap.state.requests.filter(r => /A_PurchaseOrder\(/.test(r.path)).pop()
  check('a purchase order is read through the Cloud Connector destination', po && po.number === '4100000189' && po.items.length === 1 && proxied.connects.length > connectsBefore, JSON.stringify(po))
  check('...by a CAP remote service, with sap-client from the destination', !!poReq && !!poReq.headers['x-correlation-id'] && /sap-client=100/.test(poReq.query || ''), poReq && poReq.query)
  check('a purchase order SAP does not have, through a destination: null', await lookup.getPurchaseOrder(cfg2, '4999999999') === null)

  // ---- what must stay true on a destination, whichever HTTP client makes the call
  const silent = http.createServer(() => {})
  const silentPort = await listen(silent)
  const asDest = (Name, URL, extra = {}) => ({ destinationConfiguration: { Name, Type: 'HTTP', URL, Authentication: 'BasicAuthentication', User: 'comm', Password: 'secret', ProxyType: 'Internet', ...extra }, authTokens: [{ type: 'Basic', value: 'x', http_header: { key: 'Authorization', value: basic } }] })
  destinations['s4-silent'] = asDest('s4-silent', `http://127.0.0.1:${silentPort}`)
  destinations['s4-dead'] = asDest('s4-dead', 'http://127.0.0.1:45873')
  destinations['s4-wrong'] = { ...asDest('s4-wrong', sap.url, { User: 'wrong', Password: 'wrong' }), authTokens: [{ type: 'Basic', value: 'x', http_header: { key: 'Authorization', value: 'Basic d3Jvbmc6d3Jvbmc=' } }] }
  sap.state.bearer = 'SAP-BEARER'
  destinations['s4-oauth'] = { ...asDest('s4-oauth', sap.url, { Authentication: 'OAuth2ClientCredentials' }), authTokens: [{ type: 'Bearer', value: 'SAP-BEARER', http_header: { key: 'Authorization', value: 'Bearer SAP-BEARER' } }] }
  const dCfg = (name, extra = {}, target = 'Grow') => { const p = `S4_${target.toUpperCase()}_`; return cfgOf.settings(target, { [p + 'DESTINATION']: name, ...extra }) }
  const sales = require('../srv/lib/s4-sales')
  const acmeOrder = (documentNumber, extra = {}) => ({ header: { senderName: 'Acme Retail Sdn Bhd', documentNumber, currencyCode: 'MYR', ...extra }, items: [{ description: 'TG11 Trading good', quantity: '3', unitPrice: '100.00' }] })
  const lastOf = fn => sap.state.requests.filter(fn).at(-1)
  const lastPost = () => lastOf(r => r.method === 'POST')
  const lastToken = () => lastOf(r => r.method === 'GET' && r.path.endsWith('/API_SALES_ORDER_SRV/'))

  const bill = await lookup.getBillingDocument(cfg1, '90000002')
  check('destination read: a V2 date is still readable (fiscal year from the billing date)', bill && bill.fiscalYear === '2026', JSON.stringify(bill))
  // what CAP's remote client writes to the log while a call runs (it logs with console.warn)
  const warned = async call => {
    const lines = [], usual = console.warn
    console.warn = (...args) => lines.push(args)
    try { await call() } catch { /* only the log matters here */ } finally { console.warn = usual }
    return lines
  }
  let missing
  const quiet = await warned(async () => { missing = await lookup.getBillingDocument(cfg1, '99999999') })
  check('destination read: 404 is null', missing === null)
  check('...and that expected 404 is one line in the log, without a stack trace',
    quiet.length === 1 && quiet[0].every(a => typeof a === 'string') && /A_BillingDocument\('99999999'\).*no such record \(404\)/.test(quiet[0].join(' ')), JSON.stringify(quiet))
  const loud404 = await warned(() => client.get(cfg1, 'billing', "/A_BillingDocument('99999999')"))
  check('a 404 the caller did not expect keeps the full error in the log', loud404.length === 1 && loud404[0].some(a => a instanceof Error && a.reason?.response?.status === 404))
  const mats = await lookup.customerMaterials(cfg1, '17100001')
  check('destination read: expanded items', mats.length === 2 && mats[1].price === 100, JSON.stringify(mats))

  // the logged-in user's token must never be forwarded: the Cloud SDK would try to exchange this one, and fail
  const cds = require('@sap/cds')
  cds.context = { user: new cds.User({ id: 'ana', authInfo: { token: { jwt: 'a-user-token' } } }) }
  const asUser = await rejects(client.get(cfg1, 'partner', "/A_Supplier?$top=1"))
  check('SAP is called as the destination\'s technical user, not the logged-in user', asUser === null && lastOf(r => r.path.endsWith('/A_Supplier')).headers.authorization === basic, asUser)
  cds.context = undefined

  const made1 = await sales.submit(cfg1, acmeOrder('PO-D-1', { documentDate: '2026-10-19' }))
  const p1 = lastPost()
  check('Internet destination: sales order created with token and session cookie', /^Sales order \d+$/.test(made1.reference) && p1.headers['x-csrf-token'] === 'TOKEN-1' && /SAP_SESSION=abc/.test(p1.headers.cookie || ''), made1.reference)
  check('...the login comes from the destination', p1.headers.authorization === basic)
  check('...and the V2 date goes out unchanged', /^\/Date\(\d+\)\/$/.test(sap.state.salesOrderPosts.at(-1).CustomerPurchaseOrderDate || ''), sap.state.salesOrderPosts.at(-1).CustomerPurchaseOrderDate)
  const inv = await client.post(cfg1, 'invoice', '/A_SupplierInvoice', { SupplierInvoiceIDByInvcgParty: 'D-1', InvoicingParty: '100001', CompanyCode: '1710', InvoiceGrossAmount: '1.00', DocumentCurrency: 'MYR', PostingDate: '/Date(1792368000000)/' })
  check('Internet destination: supplier invoice created', /^51056/.test(inv.SupplierInvoice || '') && sap.state.posts.at(-1).PostingDate === '/Date(1792368000000)/', JSON.stringify(inv).slice(0, 120))
  check('SAP\'s own error text through a destination', await rejects(sales.submit(cfg1, acmeOrder('PO-REJECT'))) === 'Sales order could not be created. Material TG11 is not defined for sales area 1710/10/00.')

  const made2 = await sales.submit(cfg2, acmeOrder('PO-D-2'))
  const p2 = lastPost()
  const t2 = lastToken()
  check('Cloud Connector destination: sales order created', /^Sales order \d+$/.test(made2.reference) && p2.headers['x-csrf-token'] === 'TOKEN-1', made2.reference)
  check('...sap-client from the destination on the token fetch and the POST', /sap-client=100/.test(t2.query) && /sap-client=100/.test(p2.query), `${t2.query} ${p2.query}`)
  check('...and the Cloud Connector location goes along', p2.headers['sap-connectivity-scc-location_id'] === 'LOC1', p2.headers['sap-connectivity-scc-location_id'])

  await client.get(dCfg('s4-onprem', { S4_RISE_SAP_CLIENT: '200' }, 'RISE'), 'partner', "/A_Supplier?$top=1")
  const over = lastOf(r => r.path.endsWith('/A_Supplier'))
  check('a sap-client in the settings wins over the destination\'s', /sap-client=200/.test(over.query) && !/sap-client=100/.test(over.query) && [undefined, '200'].includes(over.headers['sap-client']), `${over.query} header=${over.headers['sap-client']}`)

  const o = await client.get(dCfg('s4-oauth'), 'partner', "/A_Supplier?$top=1")
  check('a destination with OAuth2ClientCredentials logs in with its token', Array.isArray(o) && lastOf(r => r.path.endsWith('/A_Supplier')).headers.authorization === 'Bearer SAP-BEARER', lastOf(r => r.path.endsWith('/A_Supplier')).headers.authorization)
  check('a login SAP refuses: a clear message', /^SAP did not accept the login/.test(await rejects(client.get(dCfg('s4-wrong'), 'partner', "/A_Supplier?$top=1")) || ''))
  const loud401 = await warned(() => lookup.getBillingDocument(dCfg('s4-wrong'), '90000002'))
  check('...and a real error inside a "may be missing" read keeps the full error in the log', loud401.length === 1 && loud401[0].some(a => a instanceof Error && a.reason?.response?.status === 401), JSON.stringify(loud401.map(l => l.map(String))))
  check('SAP not reachable through a destination', await rejects(client.get(dCfg('s4-dead'), 'partner', "/A_Supplier?$top=1")) === 'Could not reach SAP (Grow): ECONNREFUSED')
  const READ_SLOW = 'Could not reach SAP (Grow): The operation was aborted due to timeout'
  const slowRead = await rejects(client.get(dCfg('s4-silent', { S4_TIMEOUT_MS: '300' }), 'partner', "/A_Supplier?$top=1"))
  check('a read slower than the timeout: a clear message, without the URL', slowRead === READ_SLOW, slowRead)
  silent.closeAllConnections(); silent.close()
  Object.assign(sap.state, { delayTokenMs: 300, delayPostMs: 300 })
  const slowOk = await rejects(sales.submit(dCfg('s4-internet', { S4_TIMEOUT_MS: '500' }), acmeOrder('PO-D-3')))
  check('the timeout counts per request: slow token fetch plus slow POST still succeed', slowOk === null, slowOk)
  check('...the POST through CAP, the token fetch still ours', !!lastPost().headers['x-correlation-id'] && !lastToken().headers['x-correlation-id'])
  Object.assign(sap.state, { delayTokenMs: 0, delayPostMs: 900 })
  const slowPost = await rejects(sales.submit(dCfg('s4-internet', { S4_TIMEOUT_MS: '500' }), acmeOrder('PO-D-4')))
  check('a POST slower than the timeout: the same message', slowPost === READ_SLOW, slowPost)
  Object.assign(sap.state, { delayTokenMs: 0, delayPostMs: 0 })

  // problems explained in plain words
  const msg = async name => rejects(client.get(cfgOf.settings('Grow', { S4_GROW_DESTINATION: name }), 'partner', '/A_Supplier'))
  dest.forget()
  check('unknown destination', /does not exist/.test(await msg('nope')), await msg('nope'))
  const poMsg = await rejects(client.get(cfgOf.settings('Grow', { S4_GROW_DESTINATION: 'nope' }), 'order', "/A_PurchaseOrder('1')"))
  check('unknown destination, purchase order API: the same message', /does not exist/.test(poMsg || ''), poMsg)
  check('unsupported authentication (SSO)', /does not support|not support/.test(await msg('s4-sso')), await msg('s4-sso'))
  check('destination without a stored login', /no password stored/.test(await msg('s4-badlogin')), await msg('s4-badlogin'))
  const saved = process.env.VCAP_SERVICES
  process.env.VCAP_SERVICES = '{}'; dest.forget()
  check('no destination service bound', /no destination service is bound/.test(await msg('s4-internet')), await msg('s4-internet'))
  process.env.VCAP_SERVICES = JSON.stringify({ destination: JSON.parse(saved).destination }); dest.forget()
  check('on-premise destination without the connectivity service', /no connectivity service/.test(await msg('s4-onprem')), await msg('s4-onprem'))

  await sap.stop(); destServer.close(); proxy.close(); proxy.closeAllConnections?.()
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(1) })
