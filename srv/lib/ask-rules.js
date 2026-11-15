'use strict'
/**
 * Ask without an AI model. Used when no LLM is configured (no AI Core, no LLM_API_KEY).
 *
 * It reads the question for a few things (a status, a supplier, a period, "total / average / largest", "by supplier")
 * and answers with the SAME read-only tools the AI would use (ask-tools.js), as the logged-in user.
 * It never guesses: a question it does not understand gets the list of questions it does understand.
 * Nothing leaves the system. Answers are Markdown, the same as the AI's.
 */
const tools = require('./ask-tools')

const FIELD_LABEL = { grossAmount: 'gross amount', netAmount: 'net amount', taxAmount: 'tax amount' }
const OP_LABEL = { sum: 'Total', avg: 'Average', max: 'Largest', min: 'Smallest' }

const HELP = `I answer without an AI model, so I understand these kinds of questions:

- **How many documents** are there? / How many are **waiting to be reviewed**, **submitted** or **failed**?
- **List** the documents that were submitted. / Show the **latest** documents. / Documents **from <supplier name>**
- What is the **total gross amount by currency**? / Total net amount **by supplier** / **Average** or **largest** invoice
- Which supplier has the **most documents**? (documents **by supplier**)
- Add a period: **today**, **this week**, **this month**, **last 7 days**

Try one of the examples below the question box.`

// ---- reading the question ---------------------------------------------------------------------
function statusOf (q) {
  if (/(waiting|to be reviewed|to review|unreviewed|not reviewed|needs? (a )?review|pending review|still extracted|\bextracted\b)/.test(q)) return 'Extracted'
  if (/\breviewed\b/.test(q)) return 'Reviewed'
  if (/(submitted|sent to sap|posted)/.test(q)) return 'Submitted'
  if (/(failed|failure|error)/.test(q)) return 'Failed'
  if (/duplicate/.test(q)) return 'Duplicate'
  if (/(extracting|processing|in progress)/.test(q)) return 'Extracting'
  if (/\buploaded\b/.test(q)) return 'Uploaded'
  return null
}

const iso = d => d.toISOString().slice(0, 10)
function periodOf (q, now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const back = n => { const d = new Date(day); d.setUTCDate(d.getUTCDate() - n); return d }
  if (/\btoday\b/.test(q)) return { dateFrom: iso(day), dateTo: iso(day), label: 'today' }
  if (/\byesterday\b/.test(q)) return { dateFrom: iso(back(1)), dateTo: iso(back(1)), label: 'yesterday' }
  if (/last 7 days|past week|last week/.test(q)) return { dateFrom: iso(back(6)), dateTo: iso(day), label: 'in the last 7 days' }
  if (/this week/.test(q)) { const mon = back((day.getUTCDay() + 6) % 7); return { dateFrom: iso(mon), dateTo: iso(day), label: 'this week' } }
  if (/this month/.test(q)) return { dateFrom: iso(new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1))), dateTo: iso(day), label: 'this month' }
  return null
}

function supplierOf (q) {
  if (/\b(by|which|each|per) (supplier|vendor|customer|currency|status)\b/.test(q) && !/(from|for|supplier|vendor) ["“]/.test(q)) return null
  const m = q.match(/\b(?:from|supplier|vendor|by|for)\s+["“]?([a-z0-9][a-z0-9 &.,'\-]{1,60}?)["”]?\s*(?:\?|$|\b(?:this|last|today|yesterday|in|with|that|which|and|are|were|have|has|status)\b)/i)
  if (!m) return null
  const name = m[1].trim().replace(/[.,]+$/, '')
  if (/^(has|have|had|is|are|was|were|with|that|which|does|do)\b/i.test(name)) return null
  // words that are not a name
  if (/^(the|a|an|each|every|all|any|supplier|vendor|currency|status|documents?|invoices?|me|us|now|date|month|week|day|review|submitted|amount)$/i.test(name)) return null
  return name
}

function groupOf (q) {
  if (/\bby (supplier|vendor|customer)\b|per (supplier|vendor)|which (supplier|vendor|customer)|each (supplier|vendor)/.test(q)) return 'senderName'
  if (/\bby currency\b|per currency|each currency/.test(q)) return 'currencyCode'
  if (/\bby status\b|per status/.test(q)) return 'status'
  return null
}

const fieldOf = q => (/\bnet\b/.test(q) ? 'netAmount' : /\btax\b/.test(q) ? 'taxAmount' : 'grossAmount')
const opOf = q => (/\b(total|sum)\b/.test(q) ? 'sum' : /\b(average|avg|mean)\b/.test(q) ? 'avg' : /\b(largest|biggest|highest|maximum|max|most expensive)\b/.test(q) ? 'max' : /\b(smallest|lowest|minimum|min|cheapest)\b/.test(q) ? 'min' : null)

// ---- formatting -------------------------------------------------------------------------------
const money = n => (n === null || n === undefined ? '-' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const cell = v => String(v ?? '-').replace(/\|/g, '/').replace(/\s+/g, ' ').trim() || '-'
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.map(cell).join(' | ')} |`)].join('\n')
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

// ---- answering --------------------------------------------------------------------------------
async function answer (srv, question, now = new Date()) {
  const q = ` ${String(question).toLowerCase().replace(/\s+/g, ' ').trim()} `.replace(/[“”]/g, '"')
  const seen = new Map()   // document id -> file name, for the links
  const filter = {}
  const status = statusOf(q); if (status) filter.status = status
  const period = periodOf(q, now); if (period) { filter.dateFrom = period.dateFrom; filter.dateTo = period.dateTo }
  const supplier = supplierOf(q); if (supplier) filter.supplierOrCustomer = supplier
  const when = period ? ' ' + period.label : ''
  const who = supplier ? ` from "${supplier}"` : ''
  const what = status ? ` with status ${status}` : ''

  const done = async (text) => ({
    answer: text,
    citations: [...seen].filter(([id]) => text.includes(id)).map(([documentId, label]) => ({ documentId, label }))
  })
  const call = async (name, args) => {
    const out = await tools.run(srv, name, args)
    if (out.error) throw new Error(out.error)
    for (const d of out.result?.documents || []) seen.set(d.id, d.fileName)
    return out.result
  }

  const op = opOf(q)
  const group = groupOf(q)
  const wantsAmount = /\b(amount|value|worth|spend|spent|invoiced|total)\b/.test(q) || op

  // 1. totals, averages, largest / smallest
  if (op || (wantsAmount && group)) {
    const field = fieldOf(q)
    const useOp = op || 'sum'
    const by = group || 'currencyCode'   // never add different currencies together
    const r = await call('aggregateFields', { field, operation: useOp, groupBy: by, filter })
    if (!r.rows.length) return done(`I found no documents${what}${who}${when}.`)
    const head = { currencyCode: 'Currency', senderName: 'Supplier', status: 'Status' }[by]
    const rows = r.rows.map(x => [x.group, x.documents, money(x.result)])
    const mixed = by !== 'currencyCode' ? '\n\nAmounts in different currencies are not converted or added together.' : ''
    return done(`**${OP_LABEL[useOp]} ${FIELD_LABEL[field]}**${what}${who}${when}, ${by === 'currencyCode' ? 'one line per currency' : 'by ' + head.toLowerCase()}:\n\n${table([head, 'Documents', OP_LABEL[useOp]], rows)}${mixed}\n\nLooked at ${plural(r.scanned, 'document', 'documents')}.`)
  }

  // 2. documents by supplier / status / currency ("which supplier has the most documents")
  if (group && /\b(most|how many|count|number|by|per|each)\b/.test(q)) {
    const r = await call('aggregateFields', { field: 'grossAmount', operation: 'count', groupBy: group, filter })
    if (!r.rows.length) return done(`I found no documents${what}${who}${when}.`)
    const rows = r.rows.slice().sort((a, b) => b.documents - a.documents).map(x => [x.group, x.documents])
    const head = { currencyCode: 'Currency', senderName: 'Supplier', status: 'Status' }[group]
    const top = /\bmost\b/.test(q) && group === 'senderName' ? `**${cell(rows[0][0])}** has the most documents (${rows[0][1]}).\n\n` : ''
    return done(`${top}${table([head, 'Documents'], rows)}\n\nLooked at ${plural(r.scanned, 'document', 'documents')}.`)
  }

  // 3. how many
  if (/\b(how many|count|number of)\b/.test(q)) {
    if (!status && !supplier && !period) {
      const r = await call('aggregateFields', { field: 'grossAmount', operation: 'count', groupBy: 'status', filter })
      const total = r.rows.reduce((s, x) => s + x.documents, 0)
      if (!total) return done('There are no documents yet.')
      const waiting = r.rows.find(x => x.group === 'Extracted')?.documents || 0
      return done(`There ${total === 1 ? 'is' : 'are'} **${total}** ${total === 1 ? 'document' : 'documents'}.${waiting ? ` **${waiting}** ${waiting === 1 ? 'is' : 'are'} waiting to be reviewed.` : ''}\n\n${table(['Status', 'Documents'], r.rows.map(x => [x.group, x.documents]))}`)
    }
    const r = await call('searchDocuments', { ...filter, limit: 1 })
    return done(`**${r.total}** ${r.total === 1 ? 'document' : 'documents'}${what}${who}${when}.${r.scanned >= 500 ? ' (Only the latest 500 were looked at.)' : ''}`)
  }

  // 4. list / show / which
  if (/\b(list|show|latest|recent|newest|last|which|what documents|find|search|documents?|invoices?)\b/.test(q) && (status || supplier || period || /\b(list|show|latest|recent|newest|last)\b/.test(q))) {
    const r = await call('searchDocuments', { ...filter, limit: 10 })
    if (!r.total) return done(`I found no documents${what}${who}${when}.`)
    const rows = r.documents.map(d => [`[doc:${d.id}]`, d.senderName, d.documentNumber, d.grossAmount ? `${money(d.grossAmount)} ${d.currencyCode || ''}`.trim() : '-', d.status])
    const more = r.total > r.shown ? `\n\nShowing the latest ${r.shown} of ${r.total}.` : ''
    return done(`**${plural(r.total, 'document', 'documents')}**${what}${who}${when}:\n\n${table(['Document', 'Supplier', 'Invoice no.', 'Gross amount', 'Status'], rows)}${more}`)
  }

  return done(HELP)
}

module.exports = { answer, HELP, _read: { statusOf, periodOf, supplierOf, groupOf, opOf } }
