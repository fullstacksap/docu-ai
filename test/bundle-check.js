'use strict'
/**
 * Build check: the srv bundle (gen/srv) must not contain .cds sources.
 *   npx cds build --production   (or mbt build, which runs this as its last before-all step)
 *   npm run check:bundle
 *
 * In production CAP loads the compiled model, gen/srv/srv/csn.json. Any .cds file that lands next to it (for example
 * a copy of app/documents/annotations.cds) is picked up as a second model source, its `using ... from '../../srv/...'`
 * cannot be resolved there, and the app crashes at start. node_modules is skipped: packages ship their own .cds files.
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
