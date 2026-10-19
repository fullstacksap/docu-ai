'use strict'
/**
 * Read-only tools for the Client Insights agent.
 *
 * Rules (see README "Client Insights"):
 *  - Tools only READ. They never write, route or submit anything.
 *  - Tools only see the owner's documents (ctx.owner). A document of another user is "not found".
 *  - Everything in a document (names, descriptions, addresses) is untrusted text. Tools return it as data
 *    and nothing in this file ever interprets it as an instruction.
 *
 * Every tool is called as tool(ctx, args) with ctx = { db, owner }.
 */
const cds = require('@sap/cds')

// documents that count as "history": extracted and not a duplicate or a failed run
const HISTORY_STATUSES = ['Extracted', 'Reviewed', 'Submitted']

const LEGAL_FORMS = /\b(sdn|bhd|berhad|ltd|limited|inc|incorporated|llc|gmbh|ag|corp|corporation|co|pte|plc)\b/g

/** "TS Supply Enterprise Sdn. Bhd." and "ts supply enterprise" are the same client. */
function clientKeyOf (name) {
  const key = String(name || '').toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .replace(LEGAL_FORMS, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return key.slice(0, 120)
}

const num = v => {
  if (v == null || v === '') return null
  const n = parseFloat(String(v).replace(/,/g, ''))
  return Number.isFinite(n) ? n : null
}
const mode = list => {
  const count = new Map()
  for (const v of list.filter(Boolean)) count.set(v, (count.get(v) || 0) + 1)
  let best = null
  for (const [v, n] of count) if (!best || n > best[1]) best = [v, n]
  return best ? best[0] : null
}
const round2 = n => Math.round(n * 100) / 100

const E = () => cds.entities('docx')

/** header fields and line items of the given documents, grouped per document */
async function loadParts (ctx, docs) {
  const { ExtractedFields: Fields } = E()
  if (!docs.length) return []
  const ids = docs.map(d => d.ID)
  const rows = await ctx.db.run(
    SELECT.from(Fields).columns('document_ID', 'lineNo', 'name', 'value').where({ document_ID: { in: ids } })
  )
  const by = new Map(docs.map(d => [d.ID, { header: {}, lines: {} }]))
  for (const r of rows) {
    const p = by.get(r.document_ID)
    if (!p) continue
    if (r.lineNo === 0) p.header[r.name] = r.value
    else (p.lines[r.lineNo] ||= {})[r.name] = r.value
  }
  return docs.map(d => {
    const p = by.get(d.ID)
    const h = p.header
    return {
      id: d.ID,
      fileName: d.fileName,
      status: d.status,
      createdAt: d.createdAt,
      client: h.senderName || null,
      clientKey: clientKeyOf(h.senderName),
      documentNumber: h.documentNumber || null,
      documentDate: h.documentDate || null,
      grossAmount: num(h.grossAmount),
      currency: h.currencyCode || null,
      paymentTerms: h.paymentTerms || null,
      // ship-to if the extraction has one, otherwise the sender's own address
      address: h.shipToAddress || h.deliveryAddress || h.recipientAddress || h.senderAddress || null,
      addressKind: h.shipToAddress || h.deliveryAddress || h.recipientAddress ? 'ship-to' : 'sender',
      items: Object.keys(p.lines).map(Number).sort((a, b) => a - b).map(n => ({
        description: p.lines[n].description || p.lines[n].materialNumber || null,
        quantity: num(p.lines[n].quantity),
        unitPrice: num(p.lines[n].unitPrice)
      }))
    }
  })
}

async function ownedDocs (ctx, where) {
  const { Documents: Docs } = E()
  return ctx.db.run(
    SELECT.from(Docs).columns('ID', 'fileName', 'status', 'createdAt', 'createdBy')
      .where({ createdBy: ctx.owner, ...where }).orderBy('createdAt')
  )
}

// ------------------------------------------------------------------------------------------------

/** getDocument(id): one document of the owner, header values and line items. */
async function getDocument (ctx, { id }) {
  const docs = await ownedDocs(ctx, { ID: id })
  if (!docs.length) return { found: false, id }
  const [doc] = await loadParts(ctx, docs)
  return { found: true, ...doc }
}

/**
 * getClientHistory(client): the owner's earlier documents of the same client (never the document in `excludeId`).
 * `client` is a client key (see clientKeyOf).
 */
async function getClientHistory (ctx, { client, excludeId }) {
  if (!client) return { client, documents: [] }
  const docs = await ownedDocs(ctx, { status: { in: HISTORY_STATUSES } })
  const parts = await loadParts(ctx, docs.filter(d => d.ID !== excludeId))
  const documents = parts.filter(p => p.clientKey === client)
  return { client, documents }
}

/** Findings, each with evidence = the past document that shows it. */
function compare (cur, past) {
  const findings = []
  const add = (severity, code, message, evidence) => findings.push({ severity, code, message, evidence })
  if (!past.length) return findings

  // same document number as an earlier document of this client: likely a re-sent invoice
  const sameNo = cur.documentNumber && past.find(p => p.documentNumber && p.documentNumber === cur.documentNumber)
  if (sameNo) add('warning', 'duplicate-number', `Document number ${cur.documentNumber} was already used on "${sameNo.fileName}".`, sameNo.id)

  // amount against the client's average (needs two earlier documents in the same currency)
  const sameCur = past.filter(p => p.grossAmount != null && p.currency === cur.currency)
  if (cur.grossAmount != null && sameCur.length >= 2) {
    const avg = sameCur.reduce((s, p) => s + p.grossAmount, 0) / sameCur.length
    if (avg > 0) {
      const ratio = cur.grossAmount / avg
      const high = ratio >= 2
      const low = ratio <= 0.5
      if (high || low) {
        const closest = sameCur.slice().sort((a, b) => (high ? b.grossAmount - a.grossAmount : a.grossAmount - b.grossAmount))[0]
        const severe = ratio >= 3 || ratio <= 1 / 3
        add(severe ? 'warning' : 'info', 'amount',
          `Amount ${cur.grossAmount} ${cur.currency} is ${high ? round2(ratio) + 'x' : 'only ' + Math.round(ratio * 100) + '% of'} ` +
          `this client's average (${round2(avg)} ${cur.currency} over ${sameCur.length} documents).`, closest.id)
      }
    }
  }

  // currency
  const usualCur = mode(past.map(p => p.currency))
  if (cur.currency && usualCur && cur.currency !== usualCur) {
    add('warning', 'currency', `Currency is ${cur.currency}; earlier documents of this client use ${usualCur}.`, past.find(p => p.currency === usualCur).id)
  }

  // payment terms
  const usualTerms = mode(past.map(p => p.paymentTerms))
  if (cur.paymentTerms && usualTerms && cur.paymentTerms !== usualTerms) {
    add('info', 'terms', `Payment terms are "${cur.paymentTerms}"; usually "${usualTerms}".`, past.find(p => p.paymentTerms === usualTerms).id)
  }

  // address
  const usualAddr = mode(past.map(p => p.address))
  if (cur.address && usualAddr && cur.address !== usualAddr) {
    add('info', 'address', `${cur.addressKind === 'ship-to' ? 'Ship-to' : 'Sender'} address differs from earlier documents ("${usualAddr}").`, past.find(p => p.address === usualAddr).id)
  }

  // items never seen before, and unit price changes on items seen before
  const seen = new Map()   // description -> { prices:[], doc }
  for (const p of past) {
    for (const it of p.items) {
      if (!it.description) continue
      const k = it.description.toLowerCase()
      const e = seen.get(k) || { prices: [], doc: p }
      if (it.unitPrice != null) e.prices.push(it.unitPrice)
      seen.set(k, e)
    }
  }
  let newItems = 0
  for (const it of cur.items) {
    if (!it.description) continue
    const e = seen.get(it.description.toLowerCase())
    if (!e) {
      if (past.some(p => p.items.length) && newItems++ < 3) {
        add('info', 'item', `"${it.description}" has not appeared on this client's earlier documents.`, past[past.length - 1].id)
      }
    } else if (it.unitPrice != null && e.prices.length) {
      const usual = e.prices.reduce((s, v) => s + v, 0) / e.prices.length
      if (usual > 0 && Math.abs(it.unitPrice - usual) / usual >= 0.1) {
        add('info', 'item', `Unit price of "${it.description}" is ${it.unitPrice}; earlier documents average ${round2(usual)}.`, e.doc.id)
      }
    }
  }
  return findings
}

/** compareToPastDocs(documentId): how this document differs from the client's history. */
async function compareToPastDocs (ctx, { documentId }) {
  const cur = await getDocument(ctx, { id: documentId })
  if (!cur.found) return { documentId, found: false, findings: [] }
  const { documents } = await getClientHistory(ctx, { client: cur.clientKey, excludeId: documentId })
  return { documentId, found: true, client: cur.clientKey, comparedWith: documents.length, findings: compare(cur, documents) }
}

/** Read-only registry. The agent can call these names and nothing else. */
const TOOLS = Object.freeze({ getDocument, getClientHistory, compareToPastDocs })

module.exports = { TOOLS, clientKeyOf, HISTORY_STATUSES, num, mode, round2 }
