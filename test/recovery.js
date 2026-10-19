'use strict'
/**
 * Lost-extraction recovery and bound-settings test, on a throw-away in-memory database (no server needed):
 *   npm run test:recovery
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
  const { Documents: Docs } = cds.entities('docx')
  const { recoverStuck } = require('../srv/lib/recovery')

  const old = new Date(Date.now() - 3600 * 1000).toISOString()
  const pdf = Buffer.from('%PDF-1.4 test')
  await db.run(INSERT.into(Docs).entries([
    { ID: '00000000-0000-0000-0000-000000000001', fileName: 'lost.pdf', status: 'Extracting', content: pdf, modifiedAt: old },
    { ID: '00000000-0000-0000-0000-000000000002', fileName: 'never-started.pdf', status: 'Uploaded', content: pdf, modifiedAt: old },
    { ID: '00000000-0000-0000-0000-000000000003', fileName: 'tried-3-times.pdf', status: 'Extracting', content: pdf, extractAttempts: 3, modifiedAt: old },
    { ID: '00000000-0000-0000-0000-000000000004', fileName: 'running-now.pdf', status: 'Extracting', content: pdf },
    { ID: '00000000-0000-0000-0000-000000000005', fileName: 'no-file-yet.pdf', status: 'Uploaded', modifiedAt: old },
    { ID: '00000000-0000-0000-0000-000000000006', fileName: 'done.pdf', status: 'Extracted', content: pdf, modifiedAt: old }
  ]))

  const ran = []
  const failed = []
  const opts = {
    db, Docs, log: { info () {} },
    run: async ID => { ran.push(ID); await new Promise(r => setTimeout(r, 50)) },
    fail: async (ID, text) => { failed.push(ID); await db.run(UPDATE(Docs, ID).with({ errorText: text })) }
  }

  // a second instance running right after the first: what the first one claimed is no longer "lost" for it
  await recoverStuck(opts)
  await recoverStuck(opts)
  const ids = ran.slice().sort()
  check('lost and never-started documents are run again', ids.join() === '00000000-0000-0000-0000-000000000001,00000000-0000-0000-0000-000000000002', ids.join())
  check('two instances never run the same document twice', ran.length === 2, `ran ${ran.length} times`)
  check('a document that used up its attempts is failed, not run', failed.join() === '00000000-0000-0000-0000-000000000003' && !ran.includes('00000000-0000-0000-0000-000000000003'))
  const failedDoc = await db.run(SELECT.one.from(Docs).columns('status', 'errorText').where({ ID: '00000000-0000-0000-0000-000000000003' }))
  check('the failed document says why', failedDoc.status === 'Failed' && /attempts/.test(failedDoc.errorText), failedDoc.errorText)
  check('a fresh running extraction is left alone', !ran.includes('00000000-0000-0000-0000-000000000004'))
  check('a document without a file is left alone', !ran.includes('00000000-0000-0000-0000-000000000005'))
  check('an extracted document is left alone', !ran.includes('00000000-0000-0000-0000-000000000006'))
  const lost = await db.run(SELECT.one.from(Docs).columns('extractAttempts').where({ ID: '00000000-0000-0000-0000-000000000001' }))
  check('the attempt is counted', lost.extractAttempts === 1, String(lost.extractAttempts))

  // bound settings (Cloud Foundry): user-provided service -> env, real env vars win
  const { loadBoundEnv } = require('../srv/lib/bind-env')
  const env = {
    DOX_CLIENT_ID: 'from-cf-set-env',
    VCAP_SERVICES: JSON.stringify({ 'user-provided': [{ name: 'doc-extractor-config', credentials: { DOX_URL: 'https://dox', DOX_CLIENT_ID: 'from-service', LLM_API_KEY: 'k', nested: { a: 1 } } }] })
  }
  const applied = loadBoundEnv(env)
  check('service values become env vars', env.DOX_URL === 'https://dox' && env.LLM_API_KEY === 'k', applied.join())
  check('an existing env var is not overwritten', env.DOX_CLIENT_ID === 'from-cf-set-env')
  check('nested values are ignored', env.nested === undefined)
  check('no service bound: nothing happens', loadBoundEnv({}).length === 0 && loadBoundEnv({ VCAP_SERVICES: 'not json' }).length === 0)

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()
