'use strict'
/**
 * Opens both web apps in a headless browser through the real approuter, the way they are served on BTP:
 *   /doccapui5/         Document AI   (from the HTML5 repository, with the app's own xs-app.json)
 *   /doccapdocuments/   Documents     (the same)
 *   /ui5/webapp/, /documents/webapp/  the fallback: the same pages served by the CAP service
 *
 *   npm ci && (cd .deploy/app-router && npm ci)
 *   npx playwright-core install chromium        (once)
 *   npm run test:approuter
 *
 * What is real: @sap/approuter from .deploy/app-router, its xs-app.json, each app's xs-app.json and the built files
 * (app/<name>/dist, built here when missing), the CAP service in mock mode with an in-memory database.
 * What is not: the HTML5 repository is SAP's local mock (@sap/html5-repo-mock) and there is no login. Without an
 * XSUAA binding the approuter cannot log anyone in, so it runs with authenticationMethod "none"; the CAP service
 * uses its development user. Login, roles and Work Zone itself can only be checked on BTP.
 * Nothing leaves the machine except the UI5 library download (ui5.sap.com): no SAP system, no DOX, no LLM.
 */
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawn, spawnSync } = require('child_process')

const ROOT = path.join(__dirname, '..')
const ROUTER = path.join(ROOT, '.deploy', 'app-router')
const SRV_PORT = Number(process.env.SRV_PORT || 4140)
const PORT = Number(process.env.PORT || 5140)
const MOCK_PORT = Number(process.env.MOCK_PORT || 5141)
const BASE = `http://localhost:${PORT}`
const TIMEOUT = Number(process.env.BROWSER_TIMEOUT || 90000)   // the first load fetches UI5 from the internet
const FILE = 'approuter-check.pdf'

// Requests that fail today already and do no harm; anything else that fails is reported.
const KNOWN_404 = [
  /favicon\.ico$/,
  /^\/sap\/bc\/lrep\//,                                        // Fiori elements asks for saved UI changes; outside a launchpad there are none
  /^\/(ui5|documents)\/webapp\/Component-preload\.js$/,        // the fallback serves the sources, which have no preload bundle
  /^\/(ui5|documents)\/webapp\/i18n\/i18n_\w+\.properties$/   // ... and no list of languages, so UI5 tries en_US and en first
]

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const children = []
function start (name, cmd, args, env) {
  const log = []
  const child = spawn(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] })
  child.stdout.on('data', d => log.push(String(d)))
  child.stderr.on('data', d => log.push(String(d)))
  children.push(child)
  return { name, log: () => log.join('').split('\n').slice(-15).join('\n') }
}
const stopAll = () => { for (const c of children) { try { c.kill() } catch { /* already gone */ } } }

async function waitForUrl (url, proc, ms = 60000) {
  const end = Date.now() + ms
  while (Date.now() < end) {
    try { if ((await fetch(url)).status < 500) return true } catch { /* not up yet */ }
    await sleep(500)
  }
  console.error(`${proc.name} did not answer at ${url}:\n${proc.log()}`)
  return false
}

function buildApps () {
  for (const [dir, zip] of [['ui5', 'doccapui5.zip'], ['documents', 'doccapdocuments.zip']]) {
    const cwd = path.join(ROOT, 'app', dir)
    if (fs.existsSync(path.join(cwd, 'dist', zip)) && !process.env.REBUILD) continue
    const run = spawnSync('npm', ['run', 'build'], { cwd, encoding: 'utf8' })
    if (run.status !== 0) throw new Error(`UI5 build of app/${dir} failed:\n${(run.stdout + run.stderr).slice(-1500)}`)
  }
}

// The approuter's own folder, with one change: no login (see the header). Routes and welcome file are the shipped ones.
function routerDirWithoutLogin () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'approuter-check-'))
  const xsApp = JSON.parse(fs.readFileSync(path.join(ROUTER, 'xs-app.json'), 'utf8'))
  fs.writeFileSync(path.join(dir, 'xs-app.json'), JSON.stringify({ ...xsApp, authenticationMethod: 'none' }))
  return dir
}

async function main () {
  let chromium
  try { ({ chromium } = require('playwright-core')) } catch { throw new Error('playwright-core is missing: run "npm ci"') }
  if (!fs.existsSync(path.join(ROUTER, 'node_modules', '@sap', 'approuter'))) throw new Error('the approuter is not installed: run "npm ci" in .deploy/app-router')
  buildApps()

  const srv = start('CAP service', process.execPath, [path.join(ROOT, 'node_modules', '@sap', 'cds', 'bin', 'serve.js')], {
    PORT: String(SRV_PORT), NODE_ENV: 'development', DOX_MODE: 'mock', S4_MODE: 'mock', LLM_MOCK: 'true', CDS_REQUIRES_DB_CREDENTIALS_URL: ':memory:'
  })
  if (!await waitForUrl(`http://localhost:${SRV_PORT}/odata/v4/review/`, srv)) return check('the CAP service starts in mock mode', false)

  const router = start('approuter', process.execPath, [path.join(ROOT, 'node_modules', '@sap', 'html5-repo-mock', 'index.js')], {
    PORT: String(PORT),
    MOCK_PORT: String(MOCK_PORT),
    AR_DIR: routerDirWithoutLogin(),
    MOCK_DIR: path.join(ROOT, 'app'),
    MOCK_LOOKUP_DIRS: '["dist"]',                              // the built apps, not the sources
    NODE_PATH: path.join(ROUTER, 'node_modules'),              // the approuter version that is deployed
    destinations: JSON.stringify([{ name: 'srv-api', url: `http://localhost:${SRV_PORT}`, forwardAuthToken: true }]),
    VCAP_SERVICES: ''
  })
  if (!await waitForUrl(`${BASE}/doccapui5/manifest.json`, router)) return check('the approuter starts with the HTML5 repository mock', false)

  const browser = await chromium.launch()
  const page = await (await browser.newContext({ locale: 'en-US' })).newPage()   // UI5 rejects a system locale such as en-US@posix
  page.setDefaultTimeout(TIMEOUT)

  // everything the browser asked our approuter for, and what went wrong
  const seen = []; const bad = []; const errors = []
  page.on('response', r => {
    const u = new URL(r.url())
    if (u.origin !== BASE) return
    seen.push({ path: u.pathname, status: r.status() })
    if (r.status() >= 400 && !KNOWN_404.some(k => k.test(u.pathname))) bad.push(`${r.status()} ${u.pathname}`)
  })
  page.on('pageerror', e => errors.push(String(e.message).slice(0, 200)))
  const ok = prefix => seen.some(s => decodeURIComponent(s.path).startsWith(prefix) && s.status >= 200 && s.status < 400)
  // waits until the browser has got an answer for each of these paths (they may arrive before or after the page is drawn)
  const loaded = async (...prefixes) => {
    const end = Date.now() + TIMEOUT
    while (Date.now() < end) { if (prefixes.every(ok)) return true; await sleep(250) }
    throw new Error('no good answer for ' + prefixes.filter(p => !ok(p)).join(', '))
  }
  const step = async (name, run) => {
    try { check(name, (await run()) !== false) } catch (e) { check(name, false, String(e.message).split('\n')[0].slice(0, 300)) }
  }
  const reset = () => { seen.length = 0 }

  try {
    // ---- Document AI from the HTML5 repository
    await step('the approuter\'s start page is Document AI in the HTML5 repository (/doccapui5/index.html)', async () => {
      await page.goto(BASE + '/')
      await page.waitForSelector('.sapMPage, .sapTntToolPage')
      return new URL(page.url()).pathname === '/doccapui5/index.html'
    })
    await step('Document AI reads its data below its own path (/doccapui5/odata/...)', async () => {
      return loaded('/doccapui5/Component-preload.js', '/doccapui5/odata/v4/review/Documents')
    })

    // a document to look at: uploaded from the page the way the app does it (token, POST, PUT), through the approuter
    let id = null
    await step('upload through the approuter works (CSRF token, POST, PUT of a PDF)', async () => {
      const pdf = fs.readFileSync(path.join(ROOT, 'test-data', 'pdfs', 'invoice', 'synthetic_invoice_tax_invoice.pdf')).toString('base64')
      id = await page.evaluate(async ({ pdf, name }) => {
        const service = 'odata/v4/review'
        const token = (await fetch(service + '/', { headers: { 'X-CSRF-Token': 'Fetch' } })).headers.get('X-CSRF-Token') || ''
        const created = await fetch(service + '/Documents', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': token },
          body: JSON.stringify({ fileName: name, mimeType: 'application/pdf', folder: 'Approuter check', docType: 'invoice' })
        })
        if (!created.ok) throw new Error('POST Documents answered ' + created.status)
        const { ID } = await created.json()
        const bytes = Uint8Array.from(atob(pdf), c => c.charCodeAt(0))
        const put = await fetch(`${service}/Documents(${ID})/content`, { method: 'PUT', headers: { 'Content-Type': 'application/pdf', 'X-CSRF-Token': token }, body: bytes })
        if (!put.ok) throw new Error('PUT content answered ' + put.status)
        return ID
      }, { pdf, name: FILE })
      return !!id
    })

    await step('the review screen opens the document and draws the PDF (PDF.js from /doccapui5/lib/pdfjs/)', async () => {
      await page.goto(`${BASE}/doccapui5/index.html#/review/${id}`)
      await page.waitForFunction(() => [...document.querySelectorAll('canvas')].some(c => c.width > 50 && c.height > 50))
      return loaded('/doccapui5/lib/pdfjs/pdf.min.js', `/doccapui5/odata/v4/review/Documents(${id})/content`)
    })
    // build step 6: no AI model here (as in production today), so the panel is one "Off" line, read from the service
    await step('the review screen shows the AI check panel as "Off" (getDocumentStatus through the approuter)', async () => {
      await page.waitForFunction(() => {
        const el = document.querySelector('[id$="--aiPanel"]')
        return !!el && /AI check\s*Off/.test(el.innerText) && el.querySelectorAll('button').length === 0
      })
      return loaded(`/doccapui5/odata/v4/review/Documents(${id})/ReviewService.getDocumentStatus()`)
    })

    // ---- Documents (Fiori elements) from the HTML5 repository
    await step('Documents opens from the HTML5 repository and lists the document (/doccapdocuments/)', async () => {
      reset()
      await page.goto(BASE + '/doccapdocuments/index.html')
      await page.getByText(FILE).first().waitFor()
      return loaded('/doccapdocuments/odata/v4/review/$metadata', '/doccapdocuments/Component-preload.js')
    })
    await step('"Open Review" on the object page leads to Document AI (/doccapui5/index.html#/review/<id>)', async () => {
      await page.getByText(FILE).first().click()
      await page.getByRole('button', { name: 'Open Review' }).click()
      await page.waitForURL(u => u.pathname === '/doccapui5/index.html' && u.hash === '#/review/' + id)
      await page.waitForFunction(() => [...document.querySelectorAll('canvas')].some(c => c.width > 50 && c.height > 50))
    })

    // ---- fallback: the same pages served by the CAP service, behind the approuter's central routes
    await step('fallback: Document AI still opens at /ui5/webapp/ and reads its data', async () => {
      reset()
      await page.goto(BASE + '/ui5/webapp/index.html')
      await page.getByText(FILE).first().waitFor()
      return loaded('/ui5/webapp/odata/v4/review/Documents')
    })
    await step('fallback: Documents still opens at /documents/webapp/ and "Open Review" leads to /ui5/webapp/', async () => {
      reset()
      await page.goto(BASE + '/documents/webapp/index.html')
      await page.getByText(FILE).first().click()
      await page.getByRole('button', { name: 'Open Review' }).click()
      await page.waitForURL(u => u.pathname === '/ui5/webapp/index.html' && u.hash === '#/review/' + id)
      return loaded('/documents/webapp/odata/v4/review/$metadata')
    })

    check('no request to the approuter failed', bad.length === 0, [...new Set(bad)].slice(0, 8).join(', '))
    check('no script error in the pages', errors.length === 0, [...new Set(errors)].slice(0, 5).join(' | '))
  } finally {
    await browser.close()
  }
}

main()
  .catch(e => check('the check ran', false, String(e.message)))
  .finally(() => {
    stopAll()
    console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
    process.exit(failures ? 1 : 0)
  })
