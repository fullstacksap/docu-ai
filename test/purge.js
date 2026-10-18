'use strict'
/**
 * Cleanup test for old notifications, on a throw-away in-memory database (no server needed):
 *   npm run test:purge
 */
const cds = require('@sap/cds')
const path = require('path')

let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}

;(async () => {
  cds.root = path.resolve(__dirname, '..')
  const model = await cds.load('*')
  cds.env.requires.db = { kind: 'sqlite', credentials: { url: ':memory:' } }
  const db = await cds.connect.to('db')
  await cds.deploy(model).to(db)
  const { Notification } = cds.entities('docx')
  const { purge, retentionDays } = require('../srv/lib/notifications')

  const day = 86400000
  const ago = d => new Date(Date.now() - d * day).toISOString()
  await db.run(INSERT.into(Notification).entries([
    { recipient: 'u', type: 'ExtractionFinished', message: 'older than retention', createdAt: ago(retentionDays() + 10) },
    { recipient: 'u', type: 'ExtractionFinished', message: 'just inside retention', createdAt: ago(retentionDays() - 1) },
    { recipient: 'u', type: 'SubmitSucceeded', message: 'fresh' }
  ]))
  const removed = await purge(db)
  const left = (await db.run(SELECT.from(Notification))).map(n => n.message).sort()
  check('removes only notifications older than the retention period', removed === 1 && left.join('|') === 'fresh|just inside retention', `removed ${removed}, left: ${left.join(', ')}`)
  check('a second run removes nothing', (await purge(db)) === 0)
  console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.error(e); process.exit(2) })
