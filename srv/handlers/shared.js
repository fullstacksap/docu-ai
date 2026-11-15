'use strict'
/**
 * What several handlers need: the rules that are the same everywhere (which system, which types can go to SAP,
 * who the sender is) and small request helpers. No handlers are registered here.
 */
const s4config = require('../lib/s4-config')
const { INVOICE, PURCHASE_ORDER, PAYMENT_ADVICE, POSTABLE } = require('../lib/validate')

const REQUIRED_FOR_SUBMIT = {
  invoice: ['documentNumber', 'documentDate', 'grossAmount', 'currencyCode', 'senderName'],
  purchaseOrder: ['documentNumber', 'documentDate', 'senderName'],
  paymentAdvice: ['documentNumber', 'documentDate', 'grossAmount', 'currencyCode', 'senderName']
}
// What each type becomes in SAP, and who the sender is there
const SAP_OBJECT = { invoice: 'supplier invoice', purchaseOrder: 'sales order', paymentAdvice: 'incoming payment' }
const isPostable = docType => POSTABLE.includes(docType || INVOICE)
const partyKind = docType => (docType === PURCHASE_ORDER || docType === PAYMENT_ADVICE ? 'customer' : 'supplier')
const TARGETS = ['Grow', 'RISE']

// Which system a document is checked against when nobody picked one (automatic run after extraction).
const DEFAULT_TARGET = TARGETS.includes(process.env.VALIDATION_TARGET) ? process.env.VALIDATION_TARGET : 'Grow'

const TARGET_NAMES = { Grow: 'SAP Grow', RISE: 'SAP RISE' }

const MAX_UPLOAD_MB = 20   // package.json cds.server.max_body_size

// With one real SAP system connected, that system is the target whatever the screen sent (s4-config.js).
// A company has Grow OR RISE, never both: the deployment decides (connected system, else VALIDATION_TARGET, else Grow =
// S/4HANA Public Cloud). Whatever a screen sends is ignored, so a document can never go to the wrong system.
const pickTarget = () => s4config.forcedTarget() || DEFAULT_TARGET

/** A person's first name and full name from the login (XSUAA / IAS), else from the user id ("siti.aminah@x.com" -> "Siti"). */
function whoIs (u = {}) {
  const a = u.attr || {}
  const pick = (...keys) => keys.map(k => a[k]).map(v => Array.isArray(v) ? v[0] : v).find(v => v && String(v).trim())
  const given = pick('givenName', 'given_name', 'firstName', 'first_name')
  const family = pick('familyName', 'family_name', 'lastName', 'last_name')
  let name = given ? String(given).trim().split(/\s+/)[0] : ''
  if (!name && u.id && u.id !== 'anonymous' && u.id !== 'privileged') {
    const first = String(u.id).split('@')[0].split(/[._\-\s]+/)[0]
    name = first.charAt(0).toUpperCase() + first.slice(1).toLowerCase()
  }
  return { id: u.id || null, name, fullName: [given, family].filter(Boolean).join(' ') || name }
}

/** The key of the entity a request is about (the last one in the path: Documents(ID)/content -> ID). */
const idOf = req => {
  const p = req.params[req.params.length - 1]
  return typeof p === 'object' ? p.ID : p
}

/** A LargeBinary as it comes from the database (Buffer or stream) as one Buffer. */
const asBuffer = async c => {
  if (!c) return null
  if (Buffer.isBuffer(c)) return c
  const chunks = []
  for await (const chunk of c) chunks.push(Buffer.from(chunk))
  return Buffer.concat(chunks)
}

module.exports = {
  REQUIRED_FOR_SUBMIT, SAP_OBJECT, TARGETS, TARGET_NAMES, DEFAULT_TARGET, MAX_UPLOAD_MB,
  isPostable, partyKind, pickTarget, whoIs, idOf, asBuffer
}
