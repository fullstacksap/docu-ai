'use strict'
/**
 * Read-only tools the AI may call. Every query goes through the ReviewService (srv.run), so it runs
 * as the logged-in user and is limited by whatever access rules the service has.
 * No raw SQL. Arguments are checked before anything runs. Results are capped.
 */
const MAX_ROWS = 25
const MAX_SCAN = 500   // documents looked at before filtering by field values

const STATUSES = ['Uploaded', 'Extracting', 'Extracted', 'Reviewed', 'Submitted', 'Duplicate', 'Failed']
const HEADER_FIELDS = ['documentNumber', 'documentDate', 'grossAmount', 'netAmount', 'taxAmount', 'currencyCode', 'senderName', 'purchaseOrderNumber', 'dueDate', 'paymentTerms']
const OPERATIONS = ['sum', 'count', 'avg', 'min', 'max']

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
      description: 'Get all extracted header fields and line items of one document.',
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
async function findDocs (srv, filter) {
  const { Documents } = srv.entities
  const where = {}
  if (filter.status) where.status = filter.status
  let q = SELECT.from(Documents).columns('ID', 'fileName', 'status', 'createdAt').orderBy('createdAt desc').limit(MAX_SCAN)
  q = q.where(where)
  if (filter.dateFrom) q = q.and('createdAt >=', `${filter.dateFrom}T00:00:00Z`)
  if (filter.dateTo) q = q.and('createdAt <=', `${filter.dateTo}T23:59:59Z`)
  if (filter.text) q = q.and('fileName like', `%${filter.text}%`)
  return srv.run(q)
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
    const doc = await srv.run(SELECT.one.from(Documents).columns('ID', 'fileName', 'status', 'createdAt', 'submittedRef').where({ ID: a.id }))
    if (!doc) return { found: false }
    const rows = await srv.run(
      SELECT.from(ExtractedFields).columns('lineNo', 'name', 'label', 'value', 'confidence').where({ document_ID: a.id }).orderBy('lineNo', 'name')
    )
    const header = {}
    const items = {}
    for (const r of rows) {
      if (r.lineNo === 0) header[r.name] = r.value
      else (items[r.lineNo] ||= {})[r.name] = r.value
    }
    return { found: true, id: doc.ID, fileName: doc.fileName, status: doc.status, submittedRef: doc.submittedRef, header, lineItems: Object.values(items).slice(0, MAX_ROWS) }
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
      const key = a.groupBy ? (a.groupBy === 'status' ? d.status : f[a.groupBy]) || '(none)' : 'all'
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

module.exports = { definitions, run, MAX_ROWS }
