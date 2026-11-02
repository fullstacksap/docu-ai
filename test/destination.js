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

;(async () => {
  const sap = await fake.start({ user: 'comm', password: 'secret' })

  // fake destination + token service (one server: /oauth/token and /destination-configuration/v1/destinations/<name>)
  const destinations = {}
  const seen = { destCalls: 0, tokenCalls: 0 }
  const destServer = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url.startsWith('/oauth/token')) { seen.tokenCalls++; return res.end(JSON.stringify({ access_token: 'T-' + seen.tokenCalls, expires_in: 3600 })) }
    const name = decodeURIComponent(req.url.split('/').pop())
    seen.destCalls++
    seen.destAuth = req.headers.authorization
    if (!destinations[name]) { res.statusCode = 404; return res.end('{}') }
    res.end(JSON.stringify(destinations[name]))
  })
  const destPort = await listen(destServer)

  // fake Cloud Connector proxy: accepts CONNECT, remembers the Proxy-Authorization header, pipes to the target
  const proxied = { connects: [], auth: null }
  const proxy = http.createServer()
  proxy.on('connect', (req, clientSocket, head) => {
    proxied.connects.push(req.url); proxied.auth = req.headers['proxy-authorization']
    const [host, port] = req.url.split(':')
    const upstream = net.connect(Number(port), host, () => { clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); upstream.write(head); upstream.pipe(clientSocket); clientSocket.pipe(upstream) })
    upstream.on('error', () => clientSocket.destroy())
    clientSocket.on('error', () => upstream.destroy())
  })
  const proxyPort = await listen(proxy)

  process.env.VCAP_SERVICES = JSON.stringify({
    destination: [{ credentials: { clientid: 'dc', clientsecret: 'ds', url: `http://127.0.0.1:${destPort}`, uri: `http://127.0.0.1:${destPort}` } }],
    connectivity: [{ credentials: { clientid: 'cc', clientsecret: 'cs', url: `http://127.0.0.1:${destPort}`, onpremise_proxy_host: '127.0.0.1', onpremise_proxy_http_port: String(proxyPort) } }]
  })
  const basic = 'Basic ' + Buffer.from('comm:secret').toString('base64')
  destinations['s4-internet'] = { destinationConfiguration: { Name: 's4-internet', URL: sap.url + '/', Authentication: 'BasicAuthentication', ProxyType: 'Internet' }, authTokens: [{ type: 'Basic', value: 'x', http_header: { key: 'Authorization', value: basic } }] }
  destinations['s4-onprem'] = { destinationConfiguration: { Name: 's4-onprem', URL: sap.url, Authentication: 'BasicAuthentication', ProxyType: 'OnPremise', CloudConnectorLocationId: 'LOC1', 'sap-client': '100' }, authTokens: [{ type: 'Basic', value: 'x', http_header: { key: 'Authorization', value: basic } }] }
  destinations['s4-sso'] = { destinationConfiguration: { Name: 's4-sso', URL: sap.url, Authentication: 'PrincipalPropagation' } }
  destinations['s4-badlogin'] = { destinationConfiguration: { Name: 's4-badlogin', URL: sap.url, Authentication: 'BasicAuthentication' }, authTokens: [{ type: 'Basic', error: 'no password stored' }] }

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
  check('the destination service was called with its own bearer token', seen.destAuth === 'Bearer T-1', seen.destAuth)
  check('no proxy used for an Internet destination', proxied.connects.length === 0)
  const before = seen.destCalls
  await client.get(cfg1, 'partner', "/A_Supplier?$top=1")
  check('the destination is cached for a few minutes', seen.destCalls === before, `calls ${before} -> ${seen.destCalls}`)

  // on-premise destination through the Cloud Connector proxy
  const cfg2 = cfgOf.settings('RISE', env)
  const rows = await lookup.findVendors(cfg2, 'Other Vendor')
  check('reads SAP through the Cloud Connector proxy', rows.length === 1 && rows[0].supplier === '100005', JSON.stringify(rows))
  check('the proxy got a CONNECT and the connectivity bearer token', proxied.connects.length >= 1 && /^Bearer T-\d+$/.test(proxied.auth || ''), `${proxied.connects} ${proxied.auth}`)
  const last = sap.state.requests[sap.state.requests.length - 1]
  check('sap-client from the destination is added to the request', /sap-client=100/.test(last.query || ''), last.query)

  // APIs that go through CAP remote services for URL targets stay on destination.js for destination targets (like OAuth)
  const connectsBefore = proxied.connects.length
  const po = await lookup.getPurchaseOrder(cfg2, '4100000189')
  const poReq = sap.state.requests.filter(r => /A_PurchaseOrder\(/.test(r.path)).pop()
  check('a purchase order is read through the Cloud Connector destination', po && po.number === '4100000189' && po.items.length === 1 && proxied.connects.length > connectsBefore, JSON.stringify(po))
  check('...by destination.js, not a CAP remote service, with sap-client from the destination', !!poReq && !poReq.headers['x-correlation-id'] && /sap-client=100/.test(poReq.query || ''), poReq && poReq.query)
  check('a purchase order SAP does not have, through a destination: null', await lookup.getPurchaseOrder(cfg2, '4999999999') === null)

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
