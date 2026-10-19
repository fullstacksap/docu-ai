'use strict'
/**
 * The confidence threshold is written in two places that must agree: srv/lib/config.js (what config() returns)
 * and the DocumentCounts view in db/schema.cds (what flaggedCount and stage use).
 *   npm start      (in one terminal)
 *   npm run test:config
 */
const cds = require('@sap/cds')
const { CONFIDENCE_THRESHOLD } = require('../srv/lib/config')
const BASE = process.env.BASE || 'http://localhost:4004/odata/v4/review'

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}

;(async () => {
  console.log('Base:', BASE)

  const res = await fetch(BASE + '/config()')
  const body = await res.json().catch(() => ({}))
  check('config() answers', res.status === 200, `status ${res.status}`)
  check('config() returns the threshold as a number', typeof body.confidenceThreshold === 'number', JSON.stringify(body))
  check('config() equals srv/lib/config.js', body.confidenceThreshold === CONFIDENCE_THRESHOLD, `${body.confidenceThreshold} vs ${CONFIDENCE_THRESHOLD}`)

  // the literal in the CDS view, read from the compiled model (not from the running server)
  const csn = await cds.load(require('path').join(__dirname, '..', 'db', 'schema.cds'))
  const view = JSON.stringify(csn.definitions['docx.DocumentCounts'].query)
  const literals = [...view.matchAll(/\{"ref":\["f","confidence"\]\},"<",\{"val":([0-9.]+)\}/g)].map(m => Number(m[1]))
  check('the CDS view has exactly one confidence literal', literals.length === 1, `found ${literals.length}`)
  check('config() and the CDS literal agree', literals[0] === body.confidenceThreshold, `CDS ${literals[0]} vs config() ${body.confidenceThreshold}`)

  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
