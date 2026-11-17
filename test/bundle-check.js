'use strict'
/**
 * Build check: the srv bundle (gen/srv) must not contain .cds sources, and must not install build tools.
 *   npx cds build --production   (or mbt build, which runs this as its last before-all step)
 *   npm run check:bundle
 *
 * In production CAP loads the compiled model, gen/srv/srv/csn.json. Any .cds file that lands next to it (for example
 * a copy of app/documents/annotations.cds) is picked up as a second model source, its `using ... from '../../srv/...'`
 * cannot be resolved there, and the app crashes at start. node_modules is skipped: packages ship their own .cds files.
 *
 * @sap/cds-dk is the build tool (35 MB, with its own express and handlebars). Production never loads it, so the
 * bundle's package.json and lock file must not ask npm for it (see the before-all commands in mta.yaml).
 */
const fs = require('fs')
const path = require('path')

const BUNDLE = path.join(__dirname, '..', 'gen', 'srv')

const cdsFiles = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
  if (e.name === 'node_modules') return []
  const full = path.join(dir, e.name)
  if (e.isDirectory()) return cdsFiles(full)
  return e.name.endsWith('.cds') ? [full] : []
})

if (!fs.existsSync(BUNDLE)) {
  console.error('FAIL  gen/srv does not exist. Run "npx cds build --production" first.')
  process.exit(1)
}
const found = cdsFiles(BUNDLE).map(f => path.relative(path.join(__dirname, '..'), f))
if (found.length) {
  console.error(`FAIL  gen/srv contains ${found.length} .cds file(s). Production must load srv/csn.json only:`)
  for (const f of found) console.error('      ' + f)
  console.error('      Copy only web files into gen/srv (see the before-all commands in mta.yaml).')
  process.exit(1)
}
console.log('PASS  gen/srv contains no .cds files outside node_modules')

const DK = '@sap/cds-dk'
const json = file => JSON.parse(fs.readFileSync(path.join(BUNDLE, file), 'utf8'))
const dev = Object.keys(json('package.json').devDependencies || {})
const locked = Object.keys(json('package-lock.json').packages || {}).filter(p => p === 'node_modules/' + DK || p.endsWith('/node_modules/' + DK))
const installed = fs.existsSync(path.join(BUNDLE, 'node_modules', ...DK.split('/')))
const why = [
  dev.length && `gen/srv/package.json still has devDependencies (${dev.join(', ')})`,
  locked.length && `gen/srv/package-lock.json still lists ${DK}`,
  installed && `gen/srv/node_modules/${DK} is installed`
].filter(Boolean)
if (why.length) {
  console.error(`FAIL  the srv bundle would ship ${DK} or other build tools to production:`)
  for (const w of why) console.error('      ' + w)
  console.error('      See the before-all commands and the doc-extractor-srv builder in mta.yaml.')
  process.exit(1)
}
console.log(`PASS  gen/srv does not ask for ${DK} or devDependencies` + (fs.existsSync(path.join(BUNDLE, 'node_modules')) ? ', and it is not installed' : ''))

// npm run check:agent-lookups runs as a Cloud Foundry task inside the deployed app (cf run-task doc-extractor-srv ...):
// the script and its npm script must be in the bundle
const TASK = 'srv/scripts/check-agent-lookups.js'
const taskScript = (json('package.json').scripts || {})['check:agent-lookups']
if (!fs.existsSync(path.join(BUNDLE, TASK)) || taskScript !== `node ${TASK}`) {
  console.error(`FAIL  gen/srv must contain ${TASK} and the npm script check:agent-lookups ("node ${TASK}"), for cf run-task`)
  process.exit(1)
}
console.log('PASS  gen/srv contains the check:agent-lookups task script')
