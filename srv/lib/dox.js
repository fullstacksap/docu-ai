'use strict'
/**
 * DOX client.
 *
 * Two modes:
 *   mock  - no network, returns test-data/sample-dox-job.json (default when DOX_URL is not set)
 *   real  - calls SAP Document Information Extraction using OAuth client credentials
 *
 * Env vars (put them in .env, never in Git):
 *   DOX_MODE          mock | real   (optional, auto-detected)
 *   DOX_URL           e.g. https://<tenant>.<region>.doc.cloud.sap/document-information-extraction/v1
 *   DOX_TOKEN_URL     e.g. https://<tenant>.authentication.<region>.hana.ondemand.com/oauth/token
 *   DOX_CLIENT_ID
 *   DOX_CLIENT_SECRET
 *   DOX_CLIENT        DOX client id, default "default"
 *   DOX_SCHEMA_<TYPE> deployment default schema per document type, e.g. DOX_SCHEMA_INVOICE, DOX_SCHEMA_PURCHASEORDER
 *   DOX_MOCK_SAMPLE   mock mode only: path to another sample job json (e.g. test-data/large-sample-dox-job.json)
 *   DOX_POLL_MS       poll interval, default 2000
 *   DOX_TIMEOUT_MS    give up after, default 120000
 */
const fs = require('fs')
const strict = require('./strict')
const path = require('path')

const env = process.env
const mode = () => env.DOX_MODE || (env.DOX_URL && env.DOX_CLIENT_ID ? 'real' : 'mock')

let tokenCache = { value: null, expires: 0 }

async function getToken () {
  if (tokenCache.value && Date.now() < tokenCache.expires - 30000) return tokenCache.value
  const res = await fetch(env.DOX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.DOX_CLIENT_ID,
      client_secret: env.DOX_CLIENT_SECRET
    })
  })
  if (!res.ok) throw new Error(`DOX token request failed: ${res.status}`)
  const json = await res.json()
  tokenCache = { value: json.access_token, expires: Date.now() + json.expires_in * 1000 }
  return tokenCache.value
}

async function doxFetch (urlPath, init = {}) {
  const token = await getToken()
  const res = await fetch(env.DOX_URL + urlPath, {
    ...init,
    headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` }
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`DOX ${init.method || 'GET'} ${urlPath} failed: ${res.status} ${text.slice(0, 200)}`)
  }
  return res
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Which schema a document is extracted with, in this order:
//   1. what the user picked on the document   2. the deployment default (DOX_SCHEMA_INVOICE, DOX_SCHEMA_PURCHASEORDER, ...)
//   3. the SAP schema for that document type
const SAP_DEFAULT = {
  invoice: 'SAP_invoice_schema',
  purchaseOrder: 'SAP_purchaseOrder_schema',
  paymentAdvice: 'SAP_paymentAdvice_schema',
  custom: 'SAP_OCROnly_schema'
}
function pickSchema (meta) {
  const documentType = meta.docType || 'invoice'
  return {
    documentType,
    schemaName: meta.schemaName || env['DOX_SCHEMA_' + documentType.toUpperCase()] || SAP_DEFAULT[documentType] || SAP_DEFAULT.invoice,
    schemaVersion: meta.schemaVersion || undefined // left out when empty, DOX then uses the active version
  }
}

/**
 * Extract a document. Returns the DOX job object (status DONE, with .extraction).
 * @param {Buffer} buffer file content
 * @param {{fileName:string, mimeType:string, docType?:string, schemaName?:string, schemaVersion?:string}} meta
 */
async function extract (buffer, meta) {
  if (mode() === 'mock' && strict.on()) throw strict.refuse('Document extraction (SAP DOX)')
  if (mode() === 'mock') {
    await sleep(1500) // pretend the robot is thinking
    const file = env.DOX_MOCK_SAMPLE ? path.resolve(env.DOX_MOCK_SAMPLE) : path.join(__dirname, '../../test-data/sample-dox-job.json')
    const sample = JSON.parse(fs.readFileSync(file, 'utf8'))
    // every file gets the same SAP sample invoice data; the job id says so on screen (Extraction details)
    return { ...sample, id: 'MOCK - sample data, no DOX call', fileName: meta.fileName }
  }

  // 1. upload (multipart: file + options). Verify the exact options in your Swagger page.
  const chosen = pickSchema(meta)
  const form = new FormData()
  form.append('file', new Blob([buffer], { type: meta.mimeType || 'application/pdf' }), meta.fileName)
  form.append('options', JSON.stringify({
    schemaName: chosen.schemaName,
    schemaVersion: chosen.schemaVersion,
    clientId: env.DOX_CLIENT || 'default',
    documentType: chosen.documentType
  }))
  const created = await (await doxFetch('/document/jobs', { method: 'POST', body: form })).json()

  // 2. poll until DONE (or FAILED)
  const interval = Number(env.DOX_POLL_MS || 2000)
  const deadline = Date.now() + Number(env.DOX_TIMEOUT_MS || 120000)
  while (Date.now() < deadline) {
    // returnNullValues gives the full schema (empty fields too) so reviewers can fill them in
    const job = await (await doxFetch(`/document/jobs/${created.id}?returnNullValues=true`)).json()
    if (job.status === 'DONE') return { ...job, schemaName: job.schemaName || chosen.schemaName, schemaVersion: job.schemaVersion || chosen.schemaVersion }
    if (job.status === 'FAILED') throw new Error(`DOX job ${created.id} failed`)
    await sleep(interval)
  }
  throw new Error(`DOX job ${created.id} timed out`)
}

// Readable names for the invoice fields (the sample data only has technical names like "senderName").
const LABELS = {
  documentNumber: 'Invoice Number', documentDate: 'Invoice Date', dueDate: 'Due Date',
  grossAmount: 'Gross Amount', netAmount: 'Net Amount', taxAmount: 'Tax Amount', taxRate: 'Tax Rate', taxName: 'Tax Name',
  currencyCode: 'Currency', paymentTerms: 'Payment Terms', purchaseOrderNumber: 'Purchase Order',
  senderName: 'Supplier Name', senderAddress: 'Supplier Address', senderStreet: 'Supplier Street',
  senderCity: 'Supplier City', senderPostalCode: 'Supplier Postal Code', senderExtraAddressPart: 'Supplier Address (extra)',
  materialNumber: 'Material Number', unitOfMeasure: 'Unit of Measure'
}
// anything not in the list: "unitPrice" -> "Unit Price"
const humanize = name => LABELS[name] || String(name).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase())
const labelOf = f => (f.label && f.label !== f.name ? f.label : humanize(f.name))

const asText = v => (v === null || v === undefined ? null : String(v))

/** Flatten a DOX job into rows for docx.ExtractedFields. */
function toFieldRows (job) {
  const rows = []
  const push = (f, lineNo) => rows.push({
    lineNo,
    category: f.category,
    name: f.name,
    label: labelOf(f),
    type: f.type,
    extractedValue: asText(f.value),
    value: asText(f.value),
    confidence: f.confidence ?? null,
    page: f.page ?? null,
    x: f.coordinates?.x ?? null,
    y: f.coordinates?.y ?? null,
    w: f.coordinates?.w ?? null,
    h: f.coordinates?.h ?? null
  })
  for (const f of job.extraction?.headerFields || []) push(f, 0)
  ;(job.extraction?.lineItems || []).forEach((line, i) => line.forEach(f => push(f, i + 1)))
  return rows
}

module.exports = { extract, toFieldRows, mode }