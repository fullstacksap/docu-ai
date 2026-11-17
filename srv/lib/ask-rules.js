'use strict'
/**
 * Ask without an AI model. Used when no LLM is configured (no AI Core, no LLM_API_KEY).
 *
 * It reads the question for a few things (a status, a supplier, a period, "total / average / largest", "by supplier")
 * and answers with the SAME read-only tools the AI would use (ask-tools.js), as the logged-in user.
 * It never guesses: a question it does not understand gets the list of questions it does understand.
 * That includes a question it understands only IN PART. Every recognised part is cut out of the question; if a word
 * that carries meaning is left ("did Siti change", "purchase orders", "not", "over 1000"), nothing is answered.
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
// Every reader below returns WHAT it found and WHERE ({ value, index, length }), or null. The place matters: answer()
// cuts each understood part out of the question, and what is left over decides whether the question was understood.
const find = (q, re, value) => { const m = re.exec(q); return m ? { value, index: m.index, length: m[0].length } : null }

const STATUSES = [
  ['Extracted', /waiting (?:for (?:a )?review|to be reviewed)|for (?:a )?review\b|to be reviewed|to review|unreviewed|not (?:yet )?reviewed|needs? (?:a )?review|pending review|still extracted|waiting|\bextracted\b/],
  ['Reviewed', /\breviewed\b/],
  ['Submitted', /submitted|sent to sap|posted/],
  ['Failed', /failed|failure|error/],
  ['Duplicate', /duplicate/],
  ['Extracting', /extracting|processing|in progress/],
  // "uploaded" alone is not the status: "documents uploaded today" means documents that exist, and every document was
  // uploaded. Only "status uploaded" means the documents that are still in the first status.
  ['Uploaded', /\bstatus (?:is )?uploaded\b/]
]
function findStatus (q) {
  for (const [value, re] of STATUSES) { const hit = find(q, re, value); if (hit) return hit }
  return null
}

const iso = d => d.toISOString().slice(0, 10)
function findPeriod (q, now = new Date()) {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()))
  const back = n => { const d = new Date(day); d.setUTCDate(d.getUTCDate() - n); return d }
  const mon = back((day.getUTCDay() + 6) % 7)
  const periods = [
    [/\btoday\b/, { dateFrom: iso(day), dateTo: iso(day), label: 'today' }],
    [/\byesterday\b/, { dateFrom: iso(back(1)), dateTo: iso(back(1)), label: 'yesterday' }],
    [/last 7 days|past week|last week/, { dateFrom: iso(back(6)), dateTo: iso(day), label: 'in the last 7 days' }],
    [/this week/, { dateFrom: iso(mon), dateTo: iso(day), label: 'this week' }],
    [/this month/, { dateFrom: iso(new Date(Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), 1))), dateTo: iso(day), label: 'this month' }]
  ]
  for (const [re, value] of periods) { const hit = find(q, re, value); if (hit) return hit }
  return null
}

const GROUPS = [
  ['senderName', /\bby (?:supplier|vendor|customer)s?\b|per (?:supplier|vendor)|which (?:supplier|vendor|customer)|each (?:supplier|vendor)/],
  ['currencyCode', /\bby currency\b|per currency|each currency/],
  ['status', /\bby status\b|per status/]
]
function findGroup (q) {
  for (const [value, re] of GROUPS) { const hit = find(q, re, value); if (hit) return hit }
  return null
}

const OPS = [
  ['sum', /\b(?:total|sum)\b/],
  ['avg', /\b(?:average|avg|mean)\b/],
  ['max', /\b(?:largest|biggest|highest|maximum|max|most expensive)\b/],
  ['min', /\b(?:smallest|lowest|minimum|min|cheapest)\b/]
]
function findOp (q) {
  for (const [value, re] of OPS) { const hit = find(q, re, value); if (hit) return hit }
  return null
}

const findField = q => find(q, /\bnet\b/, 'netAmount') || find(q, /\btax\b/, 'taxAmount') || find(q, /\bgross\b/, 'grossAmount') || { value: 'grossAmount', index: 0, length: 0 }

// Words that are never (the whole of) a supplier name.
const NOT_A_NAME = /^(the|a|an|each|every|all|any|supplier|vendor|currency|status|documents?|invoices?|me|us|now|date|month|week|day|review|submitted|amount)$/i
// A "name" made only of these is a period the rules do not know ("from october", "from last year", "for 2025"), not a supplier.
const TIME_WORD = /^(the|last|this|next|past|previous|year|years|month|months|week|weeks|day|days|quarter|q[1-4]|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d+)$/
// A "name" with one of these in it is a condition ("from acme over 1000", "from acme or beta"), not a name.
const CONDITION_WORD = /\b(over|under|above|below|more|less|than|between|before|after|since|until|not|except|without|or)\b/

/**
 * "from <name>", "supplier <name>", "for <name>", "by <name>". Returns the name and the place of the marker and the name.
 * Call it on a question from which the period, the status and the "by supplier" phrase were already blanked out, so
 * "from today" or "from acme submitted" does not make "today" or "acme submitted" the name.
 */
function findSupplier (q) {
  const m = /\b(from|supplier|vendor|customer|by|for)\s+["“]?([a-z0-9][a-z0-9 &.,'\-]{1,60}?)["”]?\s*(?:\?|$|\b(?:this|last|today|yesterday|in|with|that|which|and|are|were|have|has|status)\b)/i.exec(q)
  if (!m) return null
  const name = m[2].replace(/\s+/g, ' ').trim().replace(/[.,]+$/, '')
  if (/^(has|have|had|is|are|was|were|with|that|which|does|do)\b/i.test(name)) return null
  if (NOT_A_NAME.test(name)) return null
  if (name.split(' ').every(w => TIME_WORD.test(w))) return null
  if (CONDITION_WORD.test(name)) return null
  // "uploaded by siti", "changed by siti": a person who did something, which the rules cannot answer. "invoices by acme" is a supplier.
  if (m[1].toLowerCase() === 'by' && /\b[a-z]+ed\s*$/.test(q.slice(0, m.index))) return null
  return { value: name, index: m.index, length: m[0].indexOf(m[2]) + m[2].length }
}

// The plain readers (value only), as the tests and other callers use them.
const statusOf = q => findStatus(q)?.value ?? null
function periodOf (q, now = new Date()) {
  const hit = findPeriod(q, now)
  return hit ? hit.value : null
}
function supplierOf (q) {
  if (/\b(by|which|each|per) (supplier|vendor|customer|currency|status)\b/.test(q) && !/(from|for|supplier|vendor) ["“]/.test(q)) return null
  return findSupplier(q)?.value ?? null
}
const groupOf = q => findGroup(q)?.value ?? null
const fieldOf = q => findField(q).value
const opOf = q => findOp(q)?.value ?? null

// ---- was the WHOLE question understood? -------------------------------------------------------
// After the understood parts are cut out, only these words may be left. Anything else ("did siti change", "purchase
// orders", "not", "over 1000") is something the rules did not take into account, so the question is not answered.
const words = s => new Set(s.split(' '))
const FILLER = words('the a an of in on at to is are was were be been there here that which what s do does we i me us my our you please can could would have has had all any every currently now still yet already with status from for uploaded')
const NOUNS = words('document documents doc docs invoice invoices file files pdf pdfs')
const INTENT_WORDS = {
  amount: words('amount amounts value worth spend spent invoiced show list give tell'),   // totals, averages, largest / smallest
  groups: words('how many count number most total'),                                      // documents by supplier / status / currency
  count: words('how many count number total altogether overall'),
  list: words('list show display find search get give tell see latest recent newest last')
}
const COUNT_WORDS = /\b(how many|count|number of)\b/
const AMOUNT_WORDS = /\b(amount|amounts|value|worth|spend|spent|invoiced|gross|net|tax)\b/

/**
 * Reads the question: which kind of answer is asked for (intent), with which filters, and which words were NOT understood.
 * { intent: 'amount' | 'groups' | 'count' | 'list' | null, status, period, supplier, group, op, field, leftover: [words] }
 */
function read (q, now = new Date()) {
  let rest = q
  // blank out an understood part (whole words), keeping every position where it was
  const cut = hit => {
    if (!hit || !hit.length) return
    let a = hit.index; let b = hit.index + hit.length
    while (a > 0 && /[a-z0-9]/.test(rest[a - 1])) a--
    while (b < rest.length && /[a-z0-9]/.test(rest[b])) b++
    rest = rest.slice(0, a) + ' '.repeat(b - a) + rest.slice(b)
  }
  const period = findPeriod(q, now); cut(period)
  const group = findGroup(rest); cut(group)
  let status = findStatus(rest)
  let supplier = findSupplier(rest)
  // "from acme submitted", "from express processing": is the status word a status, or the end of the name? It cannot
  // be told, so neither is taken and the words stay in the question as not understood. ("from acme that were
  // submitted" and "submitted documents from acme" are clear: the status is outside the name.)
  const inside = status && supplier && status.index < supplier.index + supplier.length && status.index + status.length > supplier.index
  if (inside) { status = null; supplier = null } else {
    cut(status)
    supplier = findSupplier(rest); cut(supplier)
  }

  let op = findOp(rest)
  const counting = COUNT_WORDS.test(q)
  // "how many documents are there in total": a count. "total" only means "add up" when an amount is asked for.
  if (counting && op?.value === 'sum' && !AMOUNT_WORDS.test(q)) op = null
  const wantsAmount = AMOUNT_WORDS.test(q) || /\btotal\b/.test(q) || !!op

  let intent = null
  let field = null
  if (op || (wantsAmount && group && !counting)) {
    intent = 'amount'
    cut(op)
    field = findField(rest); cut(field)
  } else if (group && /\b(most|how many|count|number|by|per|each)\b/.test(q)) intent = 'groups'
  else if (counting) intent = 'count'
  else if (/\b(list|show|latest|recent|newest|last|which|what documents|find|search|documents?|invoices?)\b/.test(q) && (status || supplier || period || /\b(list|show|latest|recent|newest|last)\b/.test(q))) intent = 'list'

  const known = intent ? INTENT_WORDS[intent] : new Set()
  const leftover = (rest.match(/[a-z0-9]+/g) || []).filter(w => !FILLER.has(w) && !NOUNS.has(w) && !known.has(w))
  return { intent, status: status?.value || null, period: period?.value || null, supplier: supplier?.value || null, group: group?.value || null, op: op?.value || null, field: field?.value || 'grossAmount', leftover }
}

/**
 * Can the rules read this supplier name back in a question? The screens suggest "List the documents from <name>"
 * after a ranking by supplier (app/ui5/webapp/model/askSuggest.js); a name the rules would cut short ("Smith and
 * Sons" ends at "and"), cannot read ("Acme (Asia)"), or that is no name ("No supplier detected") is not suggested.
 */
function canName (name) {
  const n = String(name || '').replace(/\s+/g, ' ').trim()
  if (!n || Object.values(tools.NONE_LABEL).includes(n)) return false
  const r = read(` list the documents from ${n.toLowerCase()} `)
  return r.intent === 'list' && r.supplier === n.toLowerCase().replace(/[.,]+$/, '') && !r.status && !r.period && !r.leftover.length
}

// ---- formatting -------------------------------------------------------------------------------
const money = n => (n === null || n === undefined ? '-' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }))
const cell = v => String(v ?? '-').replace(/\|/g, '/').replace(/\s+/g, ' ').trim() || '-'
const table = (head, rows) => [`| ${head.join(' | ')} |`, `| ${head.map(() => '---').join(' | ')} |`, ...rows.map(r => `| ${r.map(cell).join(' | ')} |`)].join('\n')
const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`

// ---- answering --------------------------------------------------------------------------------
/**
 * { answer, citations, understood, intent, facts }
 * understood: false = the rules did not answer (the answer is the help text). A caller with an AI model can pass the
 * question on to it; without one, the help text is the answer.
 * intent and facts (understood answers only): what was asked for, for the suggested next questions on the screens.
 * facts: { status, period (a phrase: 'this week'), supplier (as the question spells it), group, op, field, topSupplier }.
 */
async function answer (srv, question, now = new Date()) {
  const typed = ` ${String(question).replace(/\s+/g, ' ').trim()} `.replace(/[“”]/g, '"')
  const q = typed.toLowerCase()
  const seen = new Map()   // document id -> file name, for the links
  const { intent, status, period, supplier, group, op, field, leftover } = read(q, now)

  // Not understood at all, or only in part. A part is not enough: "how many invoices did Siti change today" is not
  // "how many invoices today", and answering the second as if it were the first is a wrong answer that looks right.
  if (!intent) return { answer: HELP, citations: [], understood: false }
  if (leftover.length) {
    const part = leftover.slice(0, 8).join(' ') + (leftover.length > 8 ? ' ...' : '')
    return { answer: `I understood only part of this question, not "${part}". I do not answer a question I only partly understand, because the answer could be wrong.\n\n${HELP}`, citations: [], understood: false }
  }

  const filter = {}
  if (status) filter.status = status
  if (period) { filter.dateFrom = period.dateFrom; filter.dateTo = period.dateTo }
  if (supplier) filter.supplierOrCustomer = supplier
  const when = period ? ' ' + period.label : ''
  const who = supplier ? ` from "${supplier}"` : ''
  const what = status ? ` with status ${status}` : ''

  // the supplier as the question spells it ("TS Supply Enterprise", not "ts supply enterprise"), for the suggestions
  const at = supplier && typed.length === q.length ? q.indexOf(supplier) : -1
  const facts = {
    status,
    period: period ? period.label : null,
    supplier: supplier ? (at >= 0 ? typed.slice(at, at + supplier.length) : supplier) : null,
    group,
    op: intent === 'amount' ? (op || 'sum') : null,
    field: intent === 'amount' ? field : null,
    topSupplier: null
  }
  const done = async (text) => ({
    answer: text,
    citations: [...seen].filter(([id]) => text.includes(id)).map(([documentId, label]) => ({ documentId, label })),
    understood: true,
    intent,
    facts
  })
  const call = async (name, args) => {
    const out = await tools.run(srv, name, args)
    if (out.error) throw new Error(out.error)
    for (const d of out.result?.documents || []) seen.set(d.id, d.fileName)
    return out.result
  }

  // 1. totals, averages, largest / smallest
  if (intent === 'amount') {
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
  if (intent === 'groups') {
    const r = await call('aggregateFields', { field: 'grossAmount', operation: 'count', groupBy: group, filter })
    if (!r.rows.length) return done(`I found no documents${what}${who}${when}.`)
    const rows = r.rows.slice().sort((a, b) => b.documents - a.documents).map(x => [x.group, x.documents])
    const head = { currencyCode: 'Currency', senderName: 'Supplier', status: 'Status' }[group]
    const noName = rows[0][0] === tools.NONE_LABEL.senderName
    const top = /\bmost\b/.test(q) && group === 'senderName'
      ? (noName
          // the question is about suppliers: name the first one that was read, after saying most were not
          ? `Most documents have **no supplier detected** (${rows[0][1]}).${rows[1] ? ` Of the suppliers that were read, **${cell(rows[1][0])}** has the most documents (${rows[1][1]}).` : ''}\n\n`
          : `**${cell(rows[0][0])}** has the most documents (${rows[0][1]}).\n\n`)
      : ''
    // the first supplier the rules can name: "No supplier detected" may have the most documents
    if (group === 'senderName') facts.topSupplier = rows.map(x => x[0]).find(canName) || null
    return done(`${top}${table([head, 'Documents'], rows)}\n\nLooked at ${plural(r.scanned, 'document', 'documents')}.`)
  }

  // 3. how many
  if (intent === 'count') {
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
  const r = await call('searchDocuments', { ...filter, limit: 10 })
  if (!r.total) return done(`I found no documents${what}${who}${when}.`)
  const rows = r.documents.map(d => [`[doc:${d.id}]`, d.senderName, d.documentNumber, d.grossAmount ? `${money(d.grossAmount)} ${d.currencyCode || ''}`.trim() : '-', d.status])
  const more = r.total > r.shown ? `\n\nShowing the latest ${r.shown} of ${r.total}.` : ''
  return done(`**${plural(r.total, 'document', 'documents')}**${what}${who}${when}:\n\n${table(['Document', 'Supplier', 'Invoice no.', 'Gross amount', 'Status'], rows)}${more}`)
}

module.exports = { answer, HELP, _read: { statusOf, periodOf, supplierOf, groupOf, opOf, fieldOf, read, canName } }
