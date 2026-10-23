'use strict'
/**
 * Look before you sync: prints what DOX answers for the schema list, so the shape can be checked against the
 * code in dox.js (listSchemas). Read only, no extraction attempt. Needs the DOX_* env vars (real mode).
 *   node test/dox-schemas.js
 */
const dox = require('../srv/lib/dox')
;(async () => {
  if (dox.mode() === 'mock') { console.log('DOX is in mock mode (no DOX_URL / DOX_CLIENT_ID): nothing to look at'); return }
  const list = await dox.listSchemas()
  console.log('schemas returned:', list.length)
  for (const s of list) {
    console.log(`- ${s.name} v${s.version} type=${s.documentType} predefined=${s.predefined} state=${s.state} header=${(s.headerFields || []).length} line=${(s.lineItemFields || []).length}`)
  }
  if (list.some(s => !(s.headerFields || []).length)) console.log('\nSome entries have no fields: the detail path is probably wrong (set DOX_SCHEMA_DETAIL_PATH).')
})().catch(e => { console.error(e.message); process.exit(1) })
