'use strict'
/**
 * Submit target (SAP Grow / RISE). MOCK for now.
 *
 * Later this becomes an OData call through a BTP Destination, e.g.
 *   const api = await cds.connect.to('S4_INVOICE')   // destination configured in package.json
 *   await api.send({ method: 'POST', path: '/A_SupplierInvoice', data: ... })
 * Keep the function signature, so nothing else changes.
 */
const crypto = require('crypto')

/**
 * @param {object} payload  { header: {name: value}, items: [{name: value}] }
 * @param {string} idempotencyKey  stable key per document, so a retry never posts twice
 * @returns {Promise<{reference: string}>}
 */
async function submit (payload, idempotencyKey) {
  await new Promise(r => setTimeout(r, 500))
  if (process.env.S4_MOCK_FAIL === 'true') throw new Error('SAP rejected the invoice (mock failure, S4_MOCK_FAIL=true)')   // for tests
  const ref = 'MOCK-' + crypto.createHash('sha1').update(idempotencyKey).digest('hex').slice(0, 10).toUpperCase()
  return { reference: ref }
}

module.exports = { submit }
