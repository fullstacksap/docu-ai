'use strict'
/**
 * npm run check:agent-lookups (srv/scripts/check-agent-lookups.js), tested against the fake SAP:
 *   npm run test:agentlookups
 *
 * What the script must do for the real system: ask with GET only, print SAP numbers, names, counts and scores, and
 * nothing else: no URL, no user or password, no amount, no SAP error text. Wrong arguments or no SAP system: exit 2
 * without a request. A lookup that fails: exit 1, reported by its HTTP status only.
 * Also: the script ships in the srv bundle with its npm script, so `cf run-task` can run it (checked by check:bundle).
 */
const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const fake = require('./fake-s4')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
process.exitCode = 1

const ROOT = path.join(__dirname, '..')
const SCRIPT = path.join(ROOT, 'srv/scripts/check-agent-lookups.js')
const clean = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(S4_|MATCH_|AGENT_|VCAP_|LLM_|AICORE_|DOX_)/.test(k)))
const run = (argv, env) => new Promise(resolve => execFile(process.execPath, [SCRIPT, ...argv], { cwd: ROOT, env: { ...clean(), S4_MODE: '', ...env }, timeout: 60000 }, (err, stdout, stderr) => resolve({ code: err ? err.code : 0, out: stdout, err: stderr })))

;(async () => {
  // ---- nothing in the script can write to SAP ------------------------------------------------------
  const src = fs.readFileSync(SCRIPT, 'utf8').replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '')
  check('the script loads no submit code', !/require\(['"]\.\.\/lib\/s4['"]\)|s4-sales|s4-payment/.test(src))
  check('...and makes no POST, PATCH or DELETE', !/\.post\s*\(|\.patch\s*\(|\.delete\s*\(|method:\s*['"](POST|PATCH|PUT|DELETE)/i.test(src))
  const pkg = require('../package.json')
  check('npm script check:agent-lookups runs it from srv/ (so it ships in gen/srv)', pkg.scripts['check:agent-lookups'] === 'node srv/scripts/check-agent-lookups.js', pkg.scripts['check:agent-lookups'])

  // ---- wrong arguments, no system: exit 2, nothing asked -------------------------------------------
  const sap = await fake.start({ user: 'commuser', password: 'pa55word-x' })
  try {
    sap.state.vendors.push({ Supplier: '100010', SupplierName: 'Domestic MY Supplier 1', PostingIsBlocked: false })
    sap.state.vendors.push({ Supplier: '100011', SupplierName: 'Domestic MY Supplier 2', PostingIsBlocked: false })
    const item = { PurchaseOrderItem: '10', OrderQuantity: '7', PurchaseOrderQuantityUnit: 'PC', OrderPriceUnit: 'PC', NetPriceAmount: '980.55', NetPriceQuantity: '1' }
    sap.state.orders['4500000174'] = { PurchaseOrder: '4500000174', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [item] } }
    sap.state.orders['4500000188'] = { PurchaseOrder: '4500000188', Supplier: '100010', DocumentCurrency: 'MYR', CompanyCode: '1710', to_PurchaseOrderItem: { results: [{ ...item, PurchaseOrderItem: '20' }] } }
    const ENV = { S4_GROW_URL: sap.url, S4_GROW_USER: 'commuser', S4_GROW_PASSWORD: 'pa55word-x', S4_GROW_COMPANY_CODE: '1710' }

    let r = await run([], ENV)
    check('no --supplier: exit 2 with the usage', r.code === 2 && /Usage: npm run check:agent-lookups/.test(r.out), JSON.stringify(r))
    r = await run(['--supplier', 'Acme', '--po', '123'], ENV)
    check('a PO that is not 10 digits: exit 2', r.code === 2 && /10-digit/.test(r.out))
    r = await run(['--supplier', 'Acme', '--bogus', 'x'], ENV)
    check('an unknown argument: exit 2', r.code === 2 && /unknown argument --bogus/.test(r.out))
    r = await run(['--supplier', 'Acme'], {})
    check('no SAP system configured: exit 2, says so', r.code === 2 && /no SAP system is configured/.test(r.out), r.out)
    check('...and nothing was asked', sap.state.requests.length === 0)

    // ---- the lookups ---------------------------------------------------------------------------------
    r = await run(['--supplier', 'Domestic MY Suplier 1', '--po', '4500000174'], ENV)
    const o = r.out
    check('exit 0, all lookups answered', r.code === 0 && /All lookups answered\./.test(o), o + r.err)
    check('searchParties: numbers, names and the exact check\'s scores, best first', /0\.95 {2}100010 {2}Domestic MY Supplier 1\n {3}0\.89 {2}100011 {2}Domestic MY Supplier 2/.test(o), o)
    check('...what the exact check would do with them', /would suggest nothing \(the best is not clearly ahead/.test(o), o)
    check('getPurchaseOrder: found, its supplier number and name, its item numbers', /found: supplier 100010 {2}Domestic MY Supplier 1; 1 item that can still be invoiced: 10/.test(o), o)
    check('findOpenPurchaseOrders for the PO\'s supplier: numbers and item counts', /for supplier 100010/.test(o) && /4500000188 {2}1 open item/.test(o) && /4500000174 {2}1 open item/.test(o), o)
    check('...and whether the PO is among them', /4500000174 is among them\./.test(o))
    check('says which system and that it asks with GET only, not how it is reached', /against Grow \(through its URL setting\)\. GET requests only\./.test(o))
    check('no URL, host or port in the output', !o.includes(sap.url) && !/127\.0\.0\.1|localhost|https?:\/\//.test(o), o)
    check('no user or password in the output', !o.includes('commuser') && !o.includes('pa55word'))
    check('no amount, price or quantity in the output', !/980|\b7 PC|MYR/.test(o), o)
    check('nothing on stderr (library logs are kept out)', r.err.trim() === '', r.err)
    check('GET requests only', sap.state.requests.length > 0 && sap.state.requests.every(q => q.method === 'GET'), sap.state.requests.map(q => q.method).join())

    r = await run(['--supplier=100010'], ENV)
    check('a supplier number: found as a number, its open POs without a --po', r.code === 0 && /number {2}100010 {2}Domestic MY Supplier 1/.test(r.out) && /findOpenPurchaseOrders for supplier 100010/.test(r.out) && !/would suggest/.test(r.out), r.out)

    // ---- SAP failing: exit 1, the status only ----------------------------------------------------------
    sap.state.failNextGets = 100
    r = await run(['--supplier', 'Domestic', '--po', '4500000174'], ENV)
    sap.state.failNextGets = 0
    check('SAP failing: exit 1, each failure by its HTTP status', r.code === 1 && /FAILED: SAP answered HTTP 500/.test(r.out) && /lookups? failed\./.test(r.out), r.out)
    check('...without SAP\'s own error text', !/Internal Server Error|failNextGets/.test(r.out), r.out)
    check('...and still no URL', !r.out.includes(sap.url))
    check('still GET requests only', sap.state.requests.every(q => q.method === 'GET'))
  } finally { await sap.stop() }

  console.log(failures ? `\n${failures} FAILED` : '\nAll passed.')
  process.exitCode = failures ? 1 : 0
})().catch(e => { console.error(e); process.exitCode = 1 })
