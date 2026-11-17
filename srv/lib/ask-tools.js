'use strict'
/**
 * Read-only tools the AI may call. Every query goes through the ReviewService (srv.run), so it runs
 * as the logged-in user and is limited by whatever access rules the service has.
 * No raw SQL. Arguments are checked before anything runs. Results are capped.
 */
const MAX_ROWS = 25
// What a group without a value is called (aggregateFields with groupBy). Shown to people as it is, by the rules and the model.
const NONE_LABEL = { senderName: 'No supplier detected', currencyCode: 'No currency detected', status: '(none)' }
const MAX_SCAN = 500   // documents looked at before filtering by field values

const STATUSES = ['Uploaded', 'Needs type', 'Extracting', 'Extracted', 'Reviewed', 'Submitted', 'Duplicate', 'Failed']
const HEADER_FIELDS = ['documentNumber', 'documentDate', 'grossAmount', 'netAmount', 'taxAmount', 'currencyCode', 'senderName', 'purchaseOrderNumber', 'dueDate', 'paymentTerms']
const OPERATIONS = ['sum', 'count', 'avg', 'min', 'max']
const ACTIONS = ['open', 'validate', 'submit', 'delete']
const ACTIVE = ['Extracted', 'Reviewed']   // the statuses in which a document can be checked or submitted

// ---- tool definitions the LLM sees -----------------------------------------------------------
const definitions = [
  {
    type: 'function',
    function: {
      name: 'searchDocuments',
      description: 'Find documents. Returns the total, a count per status (byStatus) and a short list (id, file name, status, key header fields). Use this to count or list documents. With no arguments it covers all documents.',
      parameters: {
        type: 'object',
        properties: {
          status: { type: 'string', enum: STATUSES },
          supplierOrCustomer: { type: 'string', description: 'part of the sender name' },
          dateFrom: { type: 'string', description: 'YYYY-MM-DD, upload date' },
          dateTo: { type: 'string', description: 'YYYY-MM-DD, upload date' },
          text: { type: 'string', description: 'part of the file name' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'getDocument',
      description: 'Get one document in detail: its extracted header fields (with confidence, and which are still flagged for review), line items, why extraction or submit failed (errorText), the last SAP check (validation problems) and the SAP supplier picked for it.',
      parameters: {
        type: 'object',
        properties: { id: { type: 'string', description: 'document id (UUID)' } },
        required: ['id'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'getHistory',
      description: 'What people (and the system) did on documents, newest first: uploaded, extraction finished or failed, fields changed or confirmed, validated, SAP supplier picked, submitted. Use it for "who" and "when" questions: who uploaded / changed / submitted a document, what changed today, what a person did. Optionally for one document, one person, or a period.',
      parameters: {
        type: 'object',
        properties: {
          documentId: { type: 'string', description: 'document id (UUID), for the history of one document' },
          person: { type: 'string', description: 'part of a person\'s name or login' },
          dateFrom: { type: 'string', description: 'YYYY-MM-DD' },
          dateTo: { type: 'string', description: 'YYYY-MM-DD' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_ROWS }
        },
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'proposeAction',
      description: 'Offer the user a button for an action on documents: open (the review screen), validate (check against SAP), submit (send to SAP), delete. This does NOT do anything: the user sees a button and must click and confirm it. The result says which documents got a button and which cannot (with the reason). Use it when the user asks to do something, or when one action is the obvious next step (for example a document that passes the SAP check can be submitted).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ACTIONS },
          documentIds: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 10, description: 'document ids (UUIDs) from a tool result' }
        },
        required: ['action', 'documentIds'],
        additionalProperties: false
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'aggregateFields',
      description: 'Total, count, average, min or max of one numeric header field across documents, optionally grouped.',
      parameters: {
        type: 'object',
        properties: {
          field: { type: 'string', enum: HEADER_FIELDS },
          operation: { type: 'string', enum: OPERATIONS },
          groupBy: { type: 'string', enum: ['status', 'senderName', 'currencyCode'] },
          filter: {
            type: 'object',
            properties: {
              status: { type: 'string', enum: STATUSES },
              supplierOrCustomer: { type: 'string' },
              dateFrom: { type: 'string' },
              dateTo: { type: 'string' }
            },
            additionalProperties: false
          }
        },
        required: ['field', 'operation'],
        additionalProperties: false
      }
    }
  }
]

// ---- argument checks --------------------------------------------------------------------------
const isDate = s => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s))
const isUuid = s => typeof s === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s)

function checkFilter (a = {}) {
  if (typeof a !== 'object' || Array.isArray(a)) throw new Error('filter must be an object')
  if (a.status != null && !STATUSES.includes(a.status)) throw new Error('unknown status')
  if (a.supplierOrCustomer != null && (typeof a.supplierOrCustomer !== 'string' || a.supplierOrCustomer.length > 100)) throw new Error('supplierOrCustomer must be a short text')
  if (a.text != null && (typeof a.text !== 'string' || a.text.length > 100)) throw new Error('text must be a short text')
  for (const k of ['dateFrom', 'dateTo']) if (a[k] != null && !isDate(a[k])) throw new Error(`${k} must be YYYY-MM-DD`)
}

// ---- helpers ----------------------------------------------------------------------------------
/**
 * Adds the conditions that are set to a query, joined by "and". Each condition is the argument list of one .where();
 * one that is not set is false/null/undefined and is skipped. With none set the query stays unfiltered.
 * Every tool builds its filter with this. Do not chain .and() onto a query by hand: it throws ("Unexpected use of
 * .and() without prior .where()") unless a .where() with something in it came first, and .where({}) does not count.
 * That is what broke a search by date only.
 */
function withFilters (query, conditions) {
  for (const condition of conditions) if (condition) query = query.where(...condition)
  return query
}
const fromDay = d => `${d}T00:00:00Z`
const toDay = d => `${d}T23:59:59Z`

async function findDocs (srv, filter) {
  const { Documents } = srv.entities
  const q = SELECT.from(Documents).columns('ID', 'fileName', 'status', 'createdAt').orderBy('createdAt desc').limit(MAX_SCAN)
  return srv.run(withFilters(q, [
    filter.status && [{ status: filter.status }],
    filter.dateFrom && ['createdAt >=', fromDay(filter.dateFrom)],
    filter.dateTo && ['createdAt <=', toDay(filter.dateTo)],
    filter.text && ['fileName like', `%${filter.text}%`]
  ]))
}

async function headerFields (srv, ids, names) {
  if (!ids.length) return {}
  const { ExtractedFields } = srv.entities
  const rows = await srv.run(
    SELECT.from(ExtractedFields).columns('document_ID', 'name', 'value')
      .where({ lineNo: 0, document_ID: { in: ids }, name: { in: names } })
  )
  const byDoc = {}
  for (const r of rows) (byDoc[r.document_ID] ||= {})[r.name] = r.value
  return byDoc
}

const contains = (a, b) => String(a || '').toLowerCase().includes(String(b).toLowerCase())

// ---- tool implementations ---------------------------------------------------------------------
const impl = {
  async searchDocuments (srv, a) {
    checkFilter(a)
    if (a.limit != null && !(Number.isInteger(a.limit) && a.limit >= 1 && a.limit <= MAX_ROWS)) throw new Error(`limit must be 1..${MAX_ROWS}`)
    const limit = a.limit || MAX_ROWS
    const docs = await findDocs(srv, a)
    const fields = await headerFields(srv, docs.map(d => d.ID), ['documentNumber', 'senderName', 'grossAmount', 'currencyCode', 'documentDate'])
    let out = docs.map(d => ({ id: d.ID, fileName: d.fileName, status: d.status, uploaded: d.createdAt, ...(fields[d.ID] || {}) }))
    if (a.supplierOrCustomer) out = out.filter(d => contains(d.senderName, a.supplierOrCustomer))
    const byStatus = {}
    for (const d of out) byStatus[d.status] = (byStatus[d.status] || 0) + 1
    return { total: out.length, byStatus, shown: Math.min(out.length, limit), scanned: docs.length, documents: out.slice(0, limit) }
  },

  async getDocument (srv, a) {
    if (!isUuid(a.id)) throw new Error('id must be a document UUID')
    const { Documents, ExtractedFields } = srv.entities
    const doc = await srv.run(SELECT.one.from(Documents)
      .columns('ID', 'fileName', 'status', 'docType', 'createdAt', 'createdBy', 'submittedRef', 'errorText',
        'validationStatus', 'validationTarget', 'validationIssues', 'sapSupplier', 'sapSupplierName', 'flaggedCount', 'fieldCount')
      .where({ ID: a.id }))
    if (!doc) return { found: false }
    const rows = await srv.run(
      SELECT.from(ExtractedFields).columns('lineNo', 'name', 'label', 'value', 'confidence', 'reviewed', 'page').where({ document_ID: a.id }).orderBy('lineNo', 'name')
    )
    const header = {}
    const items = {}
    const fields = []   // header fields with how sure the extraction was, for "why is this flagged / weak"
    for (const r of rows) {
      if (r.lineNo === 0) {
        header[r.name] = r.value
        const confidence = r.confidence == null ? null : Math.round(Number(r.confidence) * 100)
        fields.push({
          field: r.label || r.name,
          value: r.value,
          confidencePercent: confidence,
          page: r.page,
          // same rule as DocumentCounts in db/schema.cds: not confirmed, and low confidence or empty
          flagged: !r.reviewed && (confidence === null || confidence < 85 || !r.value),
          confirmedByPerson: !!r.reviewed
        })
      } else (items[r.lineNo] ||= {})[r.name] = r.value
    }
    let problems = []
    try { problems = (JSON.parse(doc.validationIssues || '[]') || []).filter(i => String(i.severity).toLowerCase() === 'error').map(i => i.message).slice(0, 10) } catch { problems = [] }
    return {
      found: true,
      id: doc.ID,
      fileName: doc.fileName,
      status: doc.status,
      type: doc.docType,
      uploadedBy: doc.createdBy,
      submittedRef: doc.submittedRef,
      // why extraction or the last submit failed; the technical part is in [brackets]
      errorText: doc.errorText || null,
      sapCheck: doc.validationStatus ? { result: doc.validationStatus, system: doc.validationTarget, problems } : 'not checked yet',
      sapSupplier: doc.sapSupplier ? `${doc.sapSupplierName} (${doc.sapSupplier})` : null,
      flaggedCount: doc.flaggedCount,
      header,
      fields,
      lineItems: Object.values(items).slice(0, MAX_ROWS)
    }
  },

  /**
   * Only checks and describes; never changes anything. The button the user clicks calls the normal service action
   * (submit / validate / DELETE), which checks everything again. Refusals here only spare the user a click that
   * would fail anyway, and tell the AI why.
   */
  async proposeAction (srv, a) {
    if (!ACTIONS.includes(a.action)) throw new Error('unknown action')
    const ids = Array.isArray(a.documentIds) ? [...new Set(a.documentIds.map(String))] : []
    if (!ids.length || ids.length > 10 || !ids.every(isUuid)) throw new Error('documentIds must be 1 to 10 document UUIDs')
    const { Documents } = srv.entities
    const docs = await srv.run(SELECT.from(Documents)
      .columns('ID', 'fileName', 'status', 'docType', 'submittedRef', 'flaggedCount', 'validationStatus')
      .where({ ID: { in: ids } }))
    const byId = Object.fromEntries(docs.map(d => [String(d.ID).toLowerCase(), d]))

    const refusal = d => {
      const submitted = d.status === 'Submitted' || !!d.submittedRef
      if (a.action === 'delete') {
        if (submitted) return 'it was submitted to SAP; submitted documents are kept as the record'
        if (d.status === 'Extracting') return 'extraction is still running'
      }
      if (a.action === 'validate' || a.action === 'submit') {
        if (submitted) return 'it was already submitted'
        if (d.docType && !['invoice', 'purchaseOrder', 'paymentAdvice'].includes(d.docType)) return 'only invoices, purchase orders and payment advices are checked and submitted'
        if (!ACTIVE.includes(d.status)) return `its status is ${d.status}`
      }
      if (a.action === 'submit' && d.validationStatus === 'Invalid') return 'the last SAP check found problems; they must be fixed on the review screen first'
      return null
    }
    const noteFor = d => {
      if (a.action !== 'submit') return null
      const notes = []
      if (d.flaggedCount > 0) notes.push(`${d.flaggedCount} field${d.flaggedCount === 1 ? ' is' : 's are'} still flagged`)
      if (!d.validationStatus) notes.push('not checked against SAP yet (it is checked again when submitting)')
      return notes.join('; ') || null
    }

    const proposed = []
    const refused = []
    for (const id of ids) {
      const d = byId[id.toLowerCase()]
      if (!d) { refused.push({ documentId: id, reason: 'no such document' }); continue }
      const why = refusal(d)
      if (why) refused.push({ documentId: d.ID, fileName: d.fileName, reason: why })
      else proposed.push({ action: a.action, documentId: d.ID, fileName: d.fileName, status: d.status, note: noteFor(d) })
    }
    return {
      proposed,
      refused,
      documents: docs.map(d => ({ id: d.ID, fileName: d.fileName, status: d.status })),
      note: 'The user now sees a button for each proposed document. Nothing has happened yet: the user must click it and confirm.'
    }
  },

  async getHistory (srv, a) {
    for (const k of ['dateFrom', 'dateTo']) if (a[k] != null && !isDate(a[k])) throw new Error(`${k} must be YYYY-MM-DD`)
    if (a.documentId != null && !isUuid(a.documentId)) throw new Error('documentId must be a document UUID')
    if (a.person != null && (typeof a.person !== 'string' || a.person.length > 100)) throw new Error('person must be a short text')
    if (a.limit != null && !(Number.isInteger(a.limit) && a.limit >= 1 && a.limit <= MAX_ROWS)) throw new Error(`limit must be 1..${MAX_ROWS}`)
    const { History, Documents } = srv.entities
    const q = SELECT.from(History).columns('documentID', 'changedAt', 'userId', 'userName', 'text').orderBy('changedAt desc').limit(MAX_SCAN)
    let rows = await srv.run(withFilters(q, [
      a.documentId && [{ documentID: a.documentId }],
      a.dateFrom && ['changedAt >=', fromDay(a.dateFrom)],
      a.dateTo && ['changedAt <=', toDay(a.dateTo)]
    ]))
    if (a.person) rows = rows.filter(r => contains(r.userName, a.person) || contains(r.userId, a.person))
    const limit = a.limit || MAX_ROWS
    const shown = rows.slice(0, limit)
    // the file names, so the answer can name (and link) the documents
    const ids = [...new Set(shown.map(r => r.documentID).filter(Boolean))]
    const docs = ids.length ? await srv.run(SELECT.from(Documents).columns('ID', 'fileName', 'status').where({ ID: { in: ids } })) : []
    const byId = Object.fromEntries(docs.map(d => [d.ID, d]))
    return {
      total: rows.length,
      shown: shown.length,
      entries: shown.map(r => ({
        when: r.changedAt,
        who: r.userName || r.userId || 'System',
        login: r.userId,
        what: r.text,
        documentId: r.documentID,
        fileName: byId[r.documentID]?.fileName || '(deleted document)'
      })),
      // documents mentioned, in the shape the answer cards use
      documents: docs.map(d => ({ id: d.ID, fileName: d.fileName, status: d.status }))
    }
  },

  async aggregateFields (srv, a) {
    if (!HEADER_FIELDS.includes(a.field)) throw new Error('unknown field')
    if (!OPERATIONS.includes(a.operation)) throw new Error('unknown operation')
    if (a.groupBy != null && !['status', 'senderName', 'currencyCode'].includes(a.groupBy)) throw new Error('unknown groupBy')
    checkFilter(a.filter)
    const filter = a.filter || {}
    const docs = await findDocs(srv, filter)
    const names = [...new Set([a.field, 'senderName', 'currencyCode'])]
    const fields = await headerFields(srv, docs.map(d => d.ID), names)

    const groups = {}
    for (const d of docs) {
      const f = fields[d.ID] || {}
      if (filter.supplierOrCustomer && !contains(f.senderName, filter.supplierOrCustomer)) continue
      const key = a.groupBy ? (a.groupBy === 'status' ? d.status : f[a.groupBy]) || NONE_LABEL[a.groupBy] : 'all'
      const num = parseFloat(String(f[a.field] ?? '').replace(/,/g, ''))
      const g = (groups[key] ||= { documents: 0, values: [] })
      g.documents++
      if (Number.isFinite(num)) g.values.push(num)
    }
    const calc = vals => {
      if (a.operation === 'count') return vals.length
      if (!vals.length) return null
      if (a.operation === 'sum') return vals.reduce((x, y) => x + y, 0)
      if (a.operation === 'avg') return vals.reduce((x, y) => x + y, 0) / vals.length
      return a.operation === 'min' ? Math.min(...vals) : Math.max(...vals)
    }
    const rows = Object.entries(groups).slice(0, MAX_ROWS).map(([group, g]) => ({
      group, documents: g.documents, withValue: g.values.length, result: calc(g.values)
    }))
    return { field: a.field, operation: a.operation, scanned: docs.length, note: 'Amounts in different currencies are not converted; group by currencyCode when mixing.', rows }
  }
}

/** Runs one tool call. Never throws: errors go back to the model as data. */
async function run (srv, name, args) {
  const started = Date.now()
  if (!impl[name]) return { error: `Unknown tool ${name}`, ms: 0 }
  if (!args || typeof args !== 'object' || Array.isArray(args) || args.__invalid) return { error: 'Arguments were not valid JSON', ms: 0 }
  try {
    const result = await impl[name](srv, args)
    return { result, ms: Date.now() - started }
  } catch (e) {
    return { error: String(e.message).slice(0, 200), ms: Date.now() - started }
  }
}

module.exports = { definitions, run, MAX_ROWS, NONE_LABEL }
