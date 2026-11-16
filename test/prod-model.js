'use strict'
/**
 * Loads the model from the built srv bundle the way production does: started inside gen/srv with NODE_ENV=production,
 * CAP must find exactly one model source, srv/csn.json, and it must load.
 *   npx cds build --production   (or mbt build)
 *   npm run test:prodmodel
 *
 * This is the crash of 15 Nov: app/documents/annotations.cds was copied into the bundle, CAP loaded it next to
 * csn.json and the app died at start with "Can't find local module '../../srv/review-service'".
 * Nothing is started and nothing is called: no database, no SAP, no DOX.
 */
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const BUNDLE = path.join(ROOT, 'gen', 'srv')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const done = () => { console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed'); process.exit(failures ? 1 : 0) }

const built = fs.existsSync(path.join(BUNDLE, 'srv', 'csn.json'))
check('the bundle has a compiled model (gen/srv/srv/csn.json)', built, built ? '' : 'run "npx cds build --production" first')
if (failures) done()

// The bundle's own @sap/cds once mbt has installed it, else the project's (same version, from the same lock file).
const own = path.join(BUNDLE, 'node_modules', '@sap', 'cds')
const cdsPath = fs.existsSync(own) ? own : path.join(ROOT, 'node_modules', '@sap', 'cds')

// A fresh process in gen/srv, so cds.root and the production profile are what the deployed app sees.
// Only PATH is passed on: no local settings can change which files CAP picks.
const probe = `
  const cds = require(${JSON.stringify(cdsPath)})
  const path = require('path')
  const out = { root: cds.root, profiles: cds.env.profiles, sources: [] }
  // CAP's own models (e.g. @sap/cds/srv/outbox.cds) live in node_modules, in or above the bundle: not the app's sources
  const own = f => { const rel = path.relative(cds.root, f); return !rel.startsWith('..') && !rel.split(path.sep).includes('node_modules') }
  const sources = (cds.resolve('*') || []).filter(own)
  out.sources = sources.map(f => path.relative(cds.root, f).split(path.sep).join('/'))
  cds.load('*').then(
    m => { out.services = Object.keys(m.definitions).filter(n => m.definitions[n].kind === 'service') },
    e => { out.error = String(e.message) }
  ).then(() => console.log('PROBE ' + JSON.stringify(out)))
`
const run = spawnSync(process.execPath, ['-e', probe], { cwd: BUNDLE, env: { PATH: process.env.PATH, NODE_ENV: 'production' }, encoding: 'utf8' })
const line = (run.stdout || '').split('\n').find(l => l.startsWith('PROBE '))
if (!line) {
  check('the model probe ran', false, (run.stderr || run.stdout || 'no output').trim().slice(0, 400))
  done()
}
const out = JSON.parse(line.slice(6))

check('it runs as production from gen/srv', out.profiles.includes('production') && path.resolve(out.root) === path.resolve(BUNDLE), `${out.profiles} ${out.root}`)
check('production loads the model from srv/csn.json only', out.sources.length === 1 && out.sources[0] === 'srv/csn.json', out.sources.join(', '))
check('the model loads', !out.error, (out.error || '').slice(0, 300))
check('the model has ReviewService', (out.services || []).includes('ReviewService'), (out.services || []).join(', '))
// only meaningful once mbt has installed the bundle; before that there is no node_modules to look at
if (fs.existsSync(own)) check('the installed bundle has no @sap/cds-dk (build tool, not needed in production)', !fs.existsSync(path.join(BUNDLE, 'node_modules', '@sap', 'cds-dk')))
done()
