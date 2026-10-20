'use strict'
/**
 * Does the connected SAP system know every field name this app sends? Reads $metadata only, changes nothing.
 *   npm run check:s4          (needs S4_GROW_* or S4_RISE_* in .env, see srv/lib/s4-config.js)
 */
require('@sap/cds') // loads .env
const cfgOf = require('../srv/lib/s4-config')
const client = require('../srv/lib/s4-client')
const { verify } = require('../srv/lib/s4-metadata')

;(async () => {
  const targets = cfgOf.configuredTargets()
  if (!targets.length) { console.error('No SAP system is configured (S4_GROW_URL / S4_RISE_URL and a login). See srv/lib/s4-config.js.'); process.exit(2) }
  let failures = 0
  for (const target of targets) {
    const cfg = cfgOf.settings(target)
    console.log(`\n${target}: ${cfg.destination ? 'destination ' + cfg.destination : cfg.url}  (submit mode: ${cfg.mode})`)
    const xml = {}
    for (const s of ['invoice', 'partner', 'order']) xml[s] = await client.metadata(cfg, s)
    for (const r of verify(xml)) { console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.text}`); if (!r.ok) failures++ }
    for (const p of cfgOf.setupProblems(cfg, { hasPurchaseOrder: true })) { console.log(`FAIL  ${p}`); failures++ }
  }
  console.log(failures ? `\n${failures} problem(s). A FAIL on a field name means that name must be changed in srv/lib/s4-map.js (NAMES).` : '\nAll names exist.')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e.message); process.exit(1) })
