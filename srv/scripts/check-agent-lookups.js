'use strict'
/**
 * Read-only check of the two SAP lookups the exact check and the AI check depend on, against the real system:
 * searchParties (supplier candidates for a name) and findOpenPurchaseOrders (a supplier's open purchase orders), plus
 * getPurchaseOrder for the PO you name. Until now they were tested against the fake SAP only.
 *
 * In Cloud Foundry, as a task of the deployed app (uses the bound destination and settings; nothing on your machine):
 *   cf run-task doc-extractor-srv --name check-agent-lookups \
 *     --command "npm run check:agent-lookups -- --supplier 'Domestic MY Supplier 1' --po 4500000174"
 *   cf logs doc-extractor-srv --recent      (the task's output is in the app log, source TASK/check-agent-lookups)
 * Locally (optional, after `cds bind` to the destination service, or with S4_GROW_* in .env):
 *   npm run check:agent-lookups -- --supplier '<name or SAP number>' --po <10-digit PO number>
 *
 * Options: --supplier <text> (required), --po <number> (optional), --target Grow|RISE (default Grow).
 *
 * GET requests only: no POST, PATCH or DELETE. Prints only SAP numbers and names, counts and similarity scores:
 * never a URL, a destination detail, a user, an amount, a quantity, or SAP's own error text (an error is reported by
 * its HTTP status only). Exit code 0: every lookup answered; 1: a lookup failed; 2: wrong arguments or no SAP system.
 */
const out = line => process.stdout.write(line + '\n')
// the libraries' own log lines can carry URLs and SAP's error text: none of it reaches the output
for (const k of ['log', 'info', 'warn', 'error', 'debug', 'trace']) console[k] = () => {}

function args (argv) {
  const a = {}
  for (let i = 0; i < argv.length; i++) {
    const m = /^--(supplier|po|target)(?:=(.*))?$/.exec(argv[i])
    if (!m) return { error: `unknown argument ${argv[i]}` }
    a[m[1]] = m[2] !== undefined ? m[2] : argv[++i]
    if (a[m[1]] === undefined) return { error: `--${m[1]} needs a value` }
  }
  if (!a.supplier || a.supplier.trim().length < 2) return { error: '--supplier needs a name or SAP number (at least 2 characters)' }
  if (a.po !== undefined && !/^\d{10}$/.test(a.po)) return { error: '--po must be a 10-digit purchase order number' }
  a.target = /^rise$/i.test(a.target || '') ? 'RISE' : 'Grow'
  return a
}

/** An error as the output may show it: its HTTP status, never its text. */
const failed = e => {
  const status = e && e.status
  return status ? `SAP answered HTTP ${status}${status === 401 ? ' (login refused)' : status === 403 ? ' (no access to this API)' : status === 404 ? ' (not found)' : ''}` : 'SAP could not be reached (no HTTP answer)'
}
const clip = (s, n = 80) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim().slice(0, n)

async function main (argv = process.argv.slice(2)) {
  const a = args(argv)
  if (a.error) { out(`Usage: npm run check:agent-lookups -- --supplier '<name or SAP number>' [--po <10 digits>] [--target Grow|RISE]\n${a.error}`); return 2 }

  // settings: the bound doc-extractor-config service in Cloud Foundry, .env locally (loaded by @sap/cds)
  require('../lib/bind-env').loadBoundEnv()
  require('@sap/cds')
  const cfgOf = require('../lib/s4-config')
  const lookup = require('../lib/s4-lookup')
  const rules = require('../lib/agent-rules')
  if (!cfgOf.configuredTargets().includes(a.target)) { out(`${a.target}: no SAP system is configured (S4_${a.target.toUpperCase()}_DESTINATION or URL and login). Nothing was asked.`); return 2 }
  const cfg = cfgOf.settings(a.target)
  const s = rules.settings()
  let problems = 0

  out(`Agent lookups against ${a.target} (${cfg.destination ? 'through its BTP destination' : 'through its URL setting'}). GET requests only.`)

  // 1. searchParties: the candidates the exact check scores
  out(`\n1. searchParties for "${clip(a.supplier)}"`)
  let supplier = /^\d{3,}$/.test(a.supplier.trim()) ? a.supplier.trim() : null
  try {
    const hits = await lookup.searchParties(cfg, 'supplier', a.supplier, { top: 20 })
    const ranked = rules.rankParties(a.supplier, hits)
    out(`   ${hits.length} hit${hits.length === 1 ? '' : 's'}${hits.length ? ', ranked by the exact check\'s similarity (case, punctuation and legal suffixes ignored):' : ''}`)
    // a number is looked up as a number (searchParties' own match), not scored as a name
    const byNumber = r => supplier && String(r.supplier) === supplier
    for (const r of ranked.slice(0, 10)) out(`   ${byNumber(r) ? 'number' : r.score.toFixed(2)}  ${r.supplier}  ${clip(r.name)}${r.blocked ? '  (blocked)' : ''}`)
    if (!supplier) {
      const { pick, why } = rules.pickParty(ranked, s)
      out(pick ? `   The exact check would suggest ${pick.supplier} (${clip(pick.name)}).` : `   The exact check would suggest nothing (${why}).`)
      if (pick) supplier = String(pick.supplier)
    }
  } catch (e) { problems++; out(`   FAILED: ${failed(e)}`) }

  // 2. getPurchaseOrder: the PO you named, its supplier
  if (a.po) {
    out(`\n2. getPurchaseOrder ${a.po}`)
    try {
      const po = await lookup.getPurchaseOrder(cfg, a.po)
      if (!po) out('   not found')
      else {
        let name = ''
        try { const p = po.supplier ? await lookup.getParty(cfg, 'supplier', po.supplier) : null; name = p ? `  ${clip(p.name)}${p.blocked ? '  (blocked)' : ''}` : '' } catch (e) { name = `  (supplier name: ${failed(e)})` }
        out(`   found: supplier ${po.supplier || '?'}${name}; ${po.items.length} item${po.items.length === 1 ? '' : 's'} that can still be invoiced${po.items.length ? ': ' + po.items.slice(0, 10).map(i => i.item).join(', ') : ''}${po.deleted ? '; deleted' : ''}`)
        if (po.supplier) supplier = po.supplier
      }
    } catch (e) { problems++; out(`   FAILED: ${failed(e)}`) }
  }

  // 3. findOpenPurchaseOrders: for the PO's supplier, or the number given, or the one the exact check would pick
  out(`\n3. findOpenPurchaseOrders${supplier ? ` for supplier ${supplier}` : ''}`)
  if (!supplier) out('   skipped: no supplier number (give one with --supplier, or a --po, or a name the exact check picks)')
  else {
    try {
      const orders = await lookup.findOpenPurchaseOrders(cfg, supplier, { top: 10 })
      out(`   ${orders.length} open purchase order${orders.length === 1 ? '' : 's'}${cfg.companyCode ? ` in company code ${cfg.companyCode}` : ''} (newest first, at most 10):`)
      for (const o of orders) out(`   ${o.number}  ${o.openItems} open item${o.openItems === 1 ? '' : 's'}`)
      if (a.po) out(orders.some(o => o.number === a.po) ? `   ${a.po} is among them.` : `   ${a.po} is NOT among them (another supplier, another company code, deleted, fully invoiced, or older than the 10 listed).`)
    } catch (e) { problems++; out(`   FAILED: ${failed(e)}`) }
  }

  out(problems ? `\n${problems} lookup${problems === 1 ? '' : 's'} failed.` : '\nAll lookups answered.')
  return problems ? 1 : 0
}

if (require.main === module) {
  main().then(code => { process.exitCode = code }, () => { out('The check stopped because of an error (details are not printed).'); process.exitCode = 1 })
}
module.exports = { main, args }
