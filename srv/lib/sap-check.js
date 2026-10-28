'use strict'
/**
 * "Check SAP connection": the same checks as `npm run check:s4`, but run from the deployed app, so a destination and the
 * Cloud Connector are tested the way the real submit will use them. Reads $metadata only; changes nothing in SAP.
 * Returns plain lines [{ target, ok, text }]. Admin only (srv/review-service.cds).
 */
const cfgOf = require('./s4-config')
const client = require('./s4-client')
const { verify } = require('./s4-metadata')

async function run () {
  const targets = cfgOf.configuredTargets()
  if (!targets.length) {
    return [{ target: '', ok: false, text: 'No SAP system is configured on this deployment (S4_GROW_… or S4_RISE_… settings, or a destination). Without one, submit is refused (strict mode) or uses the demo.' }]
  }
  const lines = []
  for (const target of targets) {
    const cfg = cfgOf.settings(target)
    const via = cfg.destination ? `destination "${cfg.destination}"` : cfg.url
    lines.push({ target, ok: true, text: `${target}: connecting through ${via} (submit mode: ${cfg.mode})` })
    const xml = {}
    try {
      for (const s of ['invoice', 'partner', 'order']) xml[s] = await client.metadata(cfg, s)
    } catch (e) {
      lines.push({ target, ok: false, text: `${target}: ${e.message}` })
      continue
    }
    lines.push({ target, ok: true, text: `${target}: SAP answered for the invoice, business partner and purchase order APIs.` })
    for (const r of verify(xml)) lines.push({ target, ok: r.ok, text: r.text })
    for (const p of cfgOf.setupProblems(cfg, { hasPurchaseOrder: true })) lines.push({ target, ok: false, text: p })
    // customer purchase orders and payment advices (optional: invoices work without them)
    for (const [service, what] of [['salesOrder', 'sales order API (customer purchase orders, SAP_COM_0109)'], ['billing', 'billing document API (payment advices)']]) {
      try {
        await client.metadata(cfg, service)
        lines.push({ target, ok: true, text: `${target}: SAP answered for the ${what}.` })
      } catch (e) { lines.push({ target, ok: false, text: `${target}: ${what}: ${e.message}` }) }
    }
    for (const p of cfgOf.setupProblems(cfg, { kind: 'payment' })) lines.push({ target, ok: false, text: `Payment advices: ${p}` })
  }
  return lines
}

module.exports = { run }
