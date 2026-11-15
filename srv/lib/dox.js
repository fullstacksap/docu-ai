'use strict'
/**
 * DOX client.
 *
 * Two modes:
 *   mock    - no network, returns test-data/sample-dox-job.json (default when DOX_URL is not set)
 *   replay  - no DOX call: returns the recorded extraction of THIS file from test-data/dox-replay/<file name>.json
 *             (DOX_MODE=replay). For testing everything after extraction (checks, submit to SAP) when the DOX quota
 *             is used up. A file without a recording is refused, never given made-up data, so STRICT_MODE allows it.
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
 *   DOX_REPLAY_DIR    replay mode only: folder of recordings, default test-data/dox-replay
 *   DOX_POLL_MS       poll interval, default 2000
 *   DOX_TIMEOUT_MS    give up after, default 120000
 */
const fs = require('fs')
const strict = require('./strict')
const path = require('path')
const { DoxError } = require('./errors')

const env = process.env
const mode = () => env.DOX_MODE || (env.DOX_URL && env.DOX_CLIENT_ID ? 'real' : 'mock')
// no network in both: mock (one sample for every file) and replay (the recording of the file)
const offline = () => mode() === 'mock' || mode() === 'replay'

/** The recorded extraction of this file (replay mode): <name>.json, matched on the file name without extension. */
function replayOf (fileName) {
  const dir = env.DOX_REPLAY_DIR ? path.resolve(env.DOX_REPLAY_DIR) : path.join(__dirname, '../../test-data/dox-replay')
  const base = String(fileName || '').replace(/\.[^.]+$/, '')
  const file = path.join(dir, path.basename(base) + '.json')
  if (!fs.existsSync(file)) {
    throw new DoxError(`No recorded extraction for "${fileName}" (DOX_MODE=replay). Upload one of the sample files, or switch DOX back on.`,
      { detail: `replay file not found: ${file}` })
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

let tokenCache = { value: null, expires: 0 }

// Network trouble (DNS, connection refused, timeout) before any answer came back
const unreachable = (what, e) => new DoxError('Could not reach Document AI. Try again in a few minutes.',
  { detail: `DOX ${what}: ${e.cause?.code || e.message}` })

/**
 * DOX answered with an error: a plain sentence for people, the status, code and raw answer for admins.
 * DOX error bodies look like { "code": "E102", "message": "Request exceeds consumption quotas.", "details": [] }.
 */
function doxFailure (status, text, what) {
  let code = ''
  let said = ''
  try {
    const j = JSON.parse(text)
    code = j.code || j.error?.code || ''
    said = j.message || j.error?.message || ''
  } catch { /* not JSON */ }
  const detail = `DOX ${what} ${status}${code ? ' ' + code : ''}: ${String(said || text).slice(0, 200)}`
  let message
  if (status === 429) message = 'Document AI usage limit reached. Try again later, or ask your admin to raise the Document AI quota.'
  else if (status === 401 || status === 403) message = 'Document AI rejected the login. Ask your admin to check the Document AI key.'
  else if (status === 413) message = 'The file is too large for Document AI.'
  else if (status === 400 || status === 415 || status === 422) message = 'Document AI could not process this file' + (said ? ': ' + String(said).replace(/\.$/, '') + '.' : '.')
  else if (status >= 500) message = 'Document AI did not answer properly. Try again in a few minutes.'
  else message = `Document AI returned an error (${status}).`
  return new DoxError(message, { status, code, detail })
}

async function getToken () {
  if (tokenCache.value && Date.now() < tokenCache.expires - 30000) return tokenCache.value
  let res
  try {
    res = await fetch(env.DOX_TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: env.DOX_CLIENT_ID,
        client_secret: env.DOX_CLIENT_SECRET
      })
    })
  } catch (e) { throw unreachable('token request', e) }
  if (!res.ok) {
    throw new DoxError('Document AI rejected the login. Ask your admin to check the Document AI key.',
      { status: res.status, detail: `DOX token request failed: ${res.status}` })
  }
  const json = await res.json()
  tokenCache = { value: json.access_token, expires: Date.now() + json.expires_in * 1000 }
  return tokenCache.value
}

async function doxFetch (urlPath, init = {}) {
  const token = await getToken()
  const what = `${init.method || 'GET'} ${urlPath.split('?')[0]}`
  let res
  try {
    res = await fetch(env.DOX_URL + urlPath, {
      ...init,
      headers: { ...(init.headers || {}), Authorization: `Bearer ${token}` }
    })
  } catch (e) { throw unreachable(what, e) }
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw doxFailure(res.status, text, what)
  }
  return res
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

// Which schema a document is extracted with: an explicit meta.schemaName, else resolveSchema(docType)
// (deployment override DOX_SCHEMA_<TYPE>, else the SAP schema for the type; see resolve-schema.js).
const { resolveSchema } = require('./resolve-schema')
function pickSchema (meta) {
  const documentType = meta.docType || 'invoice'
  const resolved = resolveSchema(documentType)
  return {
    documentType,
    schemaName: meta.schemaName || resolved.schemaName,
    schemaVersion: meta.schemaVersion || resolved.schemaVersion // left out when empty, DOX then uses the active version
  }
}

/**
 * Extract a document. Returns the DOX job object (status DONE, with .extraction).
 * @param {Buffer} buffer file content
 * @param {{fileName:string, mimeType:string, docType?:string, schemaName?:string, schemaVersion?:string}} meta
 */
async function extract (buffer, meta) {
  if (mode() === 'mock' && strict.on()) throw strict.refuse('Document extraction (SAP DOX)')
  if (mode() === 'replay') {
    await sleep(800)
    const rec = replayOf(meta.fileName)
    const chosen = pickSchema(meta)   // the same answer as a real extraction: the schema stays on the document
    return {
      ...rec,
      id: 'REPLAY - recorded extraction, no DOX call',
      fileName: meta.fileName,
      schemaName: rec.schemaName || chosen.schemaName,
      schemaVersion: rec.schemaVersion || chosen.schemaVersion
    }
  }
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
    if (job.status === 'FAILED') {
      throw new DoxError('Document AI could not read this document. Check that it is a clear, text-based PDF.',
        { detail: `DOX job ${created.id} failed${job.error ? ': ' + JSON.stringify(job.error).slice(0, 200) : ''}` })
    }
    await sleep(interval)
  }
  throw new DoxError('Document AI took too long to answer. Try again in a few minutes.', { detail: `DOX job ${created.id} timed out` })
}
/**
 * The schemas DOX knows (read only, uses no extraction attempt). Returns an array of full schema JSON
 * (name, version, id, documentType, predefined, state, headerFields, lineItemFields), or null in mock mode.
 * ASSUMED, check in your Swagger page (run node test/dox-schemas.js first):
 *   GET /schemas                          -> an array, or { schemas: [...] } / { results: [...] }
 *   GET /schemas/{id}/versions/{version}  -> the full schema (only fetched when the list entry has no headerFields);
 *                                            change the path with DOX_SCHEMA_DETAIL_PATH, {id} and {version} are replaced.
 */
async function listSchemas () {
  if (offline()) return null
  const client = encodeURIComponent(env.DOX_CLIENT || 'default')
  const body = await (await doxFetch(`/schemas?clientId=${client}`)).json()
  const list = Array.isArray(body) ? body : (body.schemas || body.results || [])
  const detailPath = env.DOX_SCHEMA_DETAIL_PATH || '/schemas/{id}/versions/{version}'
  const full = []
  for (const s of list) {
    if (s.headerFields || !s.id) { full.push(s); continue }
    const p = detailPath.replace('{id}', encodeURIComponent(s.id)).replace('{version}', encodeURIComponent(s.version))
    try { full.push(await (await doxFetch(p)).json()) } catch (e) { full.push(s) } // keep the summary: counts will be 0
  }
  return full
}

// Readable names for the extracted fields (the DOX schemas only have technical names like "senderName").
// The label depends on the document type, because the same field means different things:
// on a purchase order the sender is the buyer, on an invoice it is the supplier.
const LABELS = {
  documentNumber: 'Invoice Number', documentDate: 'Invoice Date', dueDate: 'Due Date',
  grossAmount: 'Gross Amount', netAmount: 'Net Amount', taxAmount: 'Tax Amount', taxRate: 'Tax Rate', taxName: 'Tax Name',
  currencyCode: 'Currency', paymentTerms: 'Payment Terms', purchaseOrderNumber: 'Purchase Order',
  senderName: 'Supplier Name', senderAddress: 'Supplier Address', senderStreet: 'Supplier Street',
  senderCity: 'Supplier City', senderPostalCode: 'Supplier Postal Code', senderExtraAddressPart: 'Supplier Address (extra)',
  senderBankAccount: 'Remit-to Bank Account',
  materialNumber: 'Material Number', unitOfMeasure: 'Unit of Measure'
}
// SAP_purchaseOrder_schema: sender* = who issued the PO (the buyer). Assumed from DOX naming and seen on one
// test PO; the schema file itself has no descriptions. receiverId is left neutral because that is not confirmed.
const LABELS_PURCHASE_ORDER = {
  ...LABELS,
  documentNumber: 'PO Number', documentDate: 'PO Date', deliveryDate: 'Delivery Date', shippingTerms: 'Shipping Terms',
  taxId: 'Tax ID', taxIdNumber: 'Tax ID Number', receiverId: 'Receiver ID', senderId: 'Buyer ID',
  senderName: 'Buyer Name', senderAddress: 'Buyer Address', senderStreet: 'Buyer Street', senderHouseNumber: 'Buyer House Number',
  senderCity: 'Buyer City', senderPostalCode: 'Buyer Postal Code', senderState: 'Buyer State', senderDistrict: 'Buyer District',
  senderCountryCode: 'Buyer Country', senderPhone: 'Buyer Phone', senderFax: 'Buyer Fax', senderEmail: 'Buyer Email',
  senderExtraAddressPart: 'Buyer Address (extra)', senderBankAccount: 'Bank Account',
  shipToName: 'Ship-to Name', shipToAddress: 'Ship-to Address', shipToStreet: 'Ship-to Street', shipToHouseNumber: 'Ship-to House Number',
  shipToCity: 'Ship-to City', shipToPostalCode: 'Ship-to Postal Code', shipToState: 'Ship-to State', shipToDistrict: 'Ship-to District',
  shipToCountryCode: 'Ship-to Country', shipToPhone: 'Ship-to Phone', shipToFax: 'Ship-to Fax', shipToEmail: 'Ship-to Email',
  shipToExtraAddressPart: 'Ship-to Address (extra)',
  itemNumber: 'Item Number', supplierMaterialNumber: 'Supplier Material Number', customerMaterialNumber: 'Customer Material Number',
  senderMaterialNumber: 'Sender Material Number (deprecated)', materialNumber: 'Material Number (deprecated)'
}
// SAP_paymentAdvice_schema: 7 header and 5 line fields. The sender is assumed to be the payer (who issued the
// advice); not confirmed, the schema has no descriptions. On a line, documentNumber/documentDate are assumed to
// refer to the document being paid, so lines get their own labels (see LABELS_LINE_BY_TYPE).
const LABELS_PAYMENT_ADVICE = {
  ...LABELS,
  documentNumber: 'Payment Advice Number', documentDate: 'Advice Date', taxId: 'Tax ID',
  senderName: 'Payer Name', senderAddress: 'Payer Address',
  discountAmount: 'Discount Amount', deductionAmount: 'Deduction Amount'
}
// Line items can reuse a header field name with a different meaning; these win over the type's map on lines.
const LABELS_LINE_BY_TYPE = {
  paymentAdvice: { documentNumber: 'Referenced Document', documentDate: 'Referenced Document Date' }
}
const LABELS_BY_TYPE = { invoice: LABELS, purchaseOrder: LABELS_PURCHASE_ORDER, paymentAdvice: LABELS_PAYMENT_ADVICE }
// anything not in the list: "unitPrice" -> "Unit Price". An unknown or missing document type uses the invoice labels.
const humanize = (name, docType, lineNo) =>
  (lineNo && (LABELS_LINE_BY_TYPE[docType] || {})[name]) ||
  (LABELS_BY_TYPE[docType] || LABELS)[name] || String(name).replace(/([a-z])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase())
const labelOf = (f, docType, lineNo) => (f.label && f.label !== f.name ? f.label : humanize(f.name, docType, lineNo))

const asText = v => (v === null || v === undefined ? null : String(v))

/**
 * Flatten a DOX job into rows for docx.ExtractedFields.
 * docType picks the labels; when it is not passed, the job's own documentType is used (the schema that really ran).
 */
function toFieldRows (job, docType) {
  const type = docType || job.documentType
  const rows = []
  const push = (f, lineNo) => rows.push({
    lineNo,
    category: f.category,
    name: f.name,
    label: labelOf(f, type, lineNo),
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

// ---- which files DOX can read -------------------------------------------------------------------
// The upload screen only offers what DOX accepts. Read from DOX's GET /capabilities when it says ("fileTypes");
// otherwise, and in mock mode, the types SAP documents for Document Information Extraction.
const DEFAULT_FILE_TYPES = ['application/pdf', 'image/jpeg', 'image/png', 'image/tiff']
let capCache = null   // { at, types, source }
const CAP_CACHE_MS = 6 * 3600 * 1000

async function fileTypes () {
  if (capCache && Date.now() - capCache.at < CAP_CACHE_MS) return capCache
  let types = null
  let source = 'default'
  if (!offline()) {
    try {
      const body = await (await doxFetch('/capabilities')).json()
      const raw = body.fileTypes || body.supportedFileTypes || body.extraction?.fileTypes || null
      const list = (Array.isArray(raw) ? raw : []).map(t => String(typeof t === 'object' ? (t.mimeType || t.type || '') : t).toLowerCase().trim())
        .filter(t => /^[a-z]+\/[a-z0-9.+-]+$/.test(t))
      if (list.length) { types = [...new Set(list)]; source = 'dox' }
    } catch (e) { /* DOX unreachable or no list: the documented defaults */ }
  }
  capCache = { at: Date.now(), types: types || DEFAULT_FILE_TYPES, source }
  return capCache
}

module.exports = { extract, toFieldRows, listSchemas, fileTypes, mode, doxFailure, DEFAULT_FILE_TYPES }