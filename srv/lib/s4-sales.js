'use strict'
/**
 * A customer's purchase order -> a sales order in SAP (API_SALES_ORDER_SRV, communication scenario SAP_COM_0109).
 *
 * What is sent: the SAP customer (picked or matched by name), their order number and date, the sales area, and per
 * line a material and a quantity. SAP prices the order itself (the prices on the customer's PO are only compared).
 *
 * How a line becomes an SAP material (planLines), first match wins:
 *   1. the material number printed on the line is one this customer ordered before (or their own number for it)
 *   2. the customer's material number on the line is one SAP knows for them (MaterialByCustomer)
 *   3. the description is (nearly) the same as how an earlier order of this customer called one material
 *   4. a printed material number this customer never ordered is sent as printed, with a warning (SAP checks it)
 * Anything else stops: a person corrects the line (types the SAP material number) before it is sent.
 */
const client = require('./s4-client')
const lookup = require('./s4-lookup')
const { parseAmount, parseDate } = require('./validate')
const { S4Error } = client

const NAMES = {
  header: ['SalesOrderType', 'SalesOrganization', 'DistributionChannel', 'OrganizationDivision', 'SoldToParty',
    'PurchaseOrderByCustomer', 'CustomerPurchaseOrderDate', 'RequestedDeliveryDate'],
  navItem: 'to_Item',
  item: ['SalesOrderItem', 'Material', 'RequestedQuantity', 'RequestedQuantityUnit', 'MaterialByCustomer']
}
const MATCH = 0.6          // description similarity needed to take a material from an earlier order
const PRICE_TOLERANCE = 0.01

const odataDate = d => `/Date(${d.getTime()})/`
const same = (a, b) => lookup.norm(a) !== '' && lookup.norm(a) === lookup.norm(b)
const describeLine = (l, i) => `Line ${i + 1}${l.description ? ` ("${String(l.description).slice(0, 40)}")` : ''}`

/** Which SAP material and quantity each order line becomes. { lines: [...], problems: [{ severity, code, message }] } */
function planLines (items, catalog = []) {
  const problems = []
  const lines = []
  items.forEach((l, i) => {
    const name = describeLine(l, i)
    const printed = String(l.materialNumber || '').trim()
    const theirs = String(l.customerMaterialNumber || l.senderMaterialNumber || '').trim()
    let hit = null
    let how = null
    if (printed) {
      hit = catalog.find(c => same(c.material, printed)) || catalog.find(c => same(c.customerMaterial, printed))
      how = hit ? 'material' : null
    }
    if (!hit && theirs) {
      hit = catalog.find(c => same(c.customerMaterial, theirs)) || catalog.find(c => same(c.material, theirs))
      how = hit ? 'customer-material' : null
    }
    if (!hit && !printed && l.description) {
      // the material code written in the description ("TG11 Trading good"), else the closest earlier description
      const words = new Set(lookup.norm(l.description).split(' '))
      const coded = catalog.filter(c => words.has(lookup.norm(c.material)))
      if (coded.length === 1) { hit = coded[0]; how = 'description' } else {
        const scored = catalog.map(c => ({ c, score: same(c.text, l.description) ? 1 : lookup.similarity(l.description, c.text) }))
          .sort((a, b) => b.score - a.score)
        if (scored[0] && scored[0].score >= MATCH && !(scored[1] && scored[1].score === scored[0].score)) {
          hit = scored[0].c
          how = 'description'
        }
      }
    }
    const material = hit ? hit.material : printed.toUpperCase()
    if (!material) {
      problems.push({ severity: 'error', code: 'line-material', message: `${name}: no SAP material found. This customer never ordered anything called like this. Type the SAP material number into the line's material number.` })
      return
    }
    if (!hit) problems.push({ severity: 'warning', code: 'line-material-new', message: `${name}: material ${material} is sent as printed. This customer has not ordered it before, so SAP decides whether it can be sold to them.` })

    const quantity = parseAmount(l.quantity)
    if (quantity === null || quantity <= 0) {
      problems.push({ severity: 'error', code: 'line-quantity', message: `${name}: the quantity "${l.quantity || ''}" is not a positive number.` })
      return
    }
    const price = parseAmount(l.unitPrice)
    if (hit && hit.price && price !== null && Math.abs(price - hit.price) / hit.price > PRICE_TOLERANCE) {
      problems.push({ severity: 'warning', code: 'line-price', message: `${name}: the customer expects ${price.toFixed(2)} per unit; their last order of ${material} was priced at ${hit.price.toFixed(2)}. SAP prices the new order itself.` })
    }
    lines.push({ material, quantity, unit: hit ? hit.unit : '', customerMaterial: theirs || (hit && hit.customerMaterial) || '', how })
  })
  return { lines, problems }
}

/** The customer's sales area to use: the configured one, else the only one they have. { area } or { problem } */
function pickSalesArea (cfg, areas) {
  const fit = areas.filter(a =>
    (!cfg.salesOrg || a.salesOrg === cfg.salesOrg) &&
    (!cfg.distributionChannel || a.distributionChannel === cfg.distributionChannel) &&
    (!cfg.division || a.division === cfg.division))
  if (fit.length === 1) return { area: fit[0] }
  const p = `S4_${cfg.target.toUpperCase()}_`
  if (!fit.length) {
    return { problem: cfg.salesOrg
      ? `The customer is not set up for sales organization ${cfg.salesOrg} in ${cfg.target}. Ask master data to extend the customer.`
      : `The customer is not set up for any sales area in ${cfg.target}. Ask master data to extend the customer.` }
  }
  return { problem: `The customer is set up for ${fit.length} sales areas in ${cfg.target}, so the app cannot choose. Set ${p}SALES_ORG (and ${p}DISTRIBUTION_CHANNEL, ${p}DIVISION if needed).` }
}

/** The body for POST /A_SalesOrder (deep insert with its items). Pure. */
function mapSalesOrder (header, plan, { cfg, customer, area }) {
  const body = {
    SalesOrderType: cfg.salesOrderType || 'OR',
    SalesOrganization: area.salesOrg,
    DistributionChannel: area.distributionChannel,
    OrganizationDivision: area.division,
    SoldToParty: customer,
    PurchaseOrderByCustomer: String(header.documentNumber || '').slice(0, 35)
  }
  const ordered = parseDate(header.documentDate)
  if (ordered) body.CustomerPurchaseOrderDate = odataDate(ordered)
  const wanted = parseDate(header.deliveryDate)
  if (wanted) body.RequestedDeliveryDate = odataDate(wanted)
  body[NAMES.navItem] = plan.lines.map((l, i) => {
    const item = { SalesOrderItem: String((i + 1) * 10), Material: l.material, RequestedQuantity: String(l.quantity) }
    if (l.unit) item.RequestedQuantityUnit = l.unit
    if (l.customerMaterial) item.MaterialByCustomer = l.customerMaterial.slice(0, 35)
    return item
  })
  return body
}

/**
 * Everything SAP would say before the order is created (used by validation and by submit).
 * { customer, area, plan, problems: [{ field, severity, code, message }] }
 */
async function prepare (cfg, payload, { customer: picked } = {}) {
  const { header, items } = payload
  const problems = []
  const add = (field, severity, code, message) => problems.push({ field, severity, code, message })

  let customer = picked || null
  if (!customer && header.senderName) {
    const found = await lookup.findParties(cfg, 'customer', header.senderName)
    if (!found.length) add('senderName', 'error', 'customer', `Customer "${header.senderName}" was not found in ${cfg.target}. Pick the SAP customer on the review screen, or ask master data to create it.`)
    else if (found.length > 1) add('senderName', 'error', 'customer-ambiguous', `More than one customer in ${cfg.target} is called "${header.senderName}". Pick the right one on the review screen.`)
    else if (found[0].blocked) add('senderName', 'error', 'customer-blocked', `Customer "${found[0].name}" is blocked for orders or postings in ${cfg.target}.`)
    else customer = found[0].supplier
  }
  if (!customer) return { customer: null, area: null, plan: null, problems }

  const { area, problem } = pickSalesArea(cfg, await lookup.customerSalesAreas(cfg, customer))
  if (problem) add('senderName', 'error', 'sales-area', problem)
  if (area && header.currencyCode && area.currency && area.currency !== header.currencyCode) {
    add('currencyCode', 'warning', 'currency', `The customer orders in ${header.currencyCode}, but is set up for ${area.currency} in SAP. The sales order will be in ${area.currency}.`)
  }

  if (header.documentNumber) {
    const existing = await lookup.findSalesOrder(cfg, { customer, reference: header.documentNumber })
    if (existing) add('documentNumber', 'error', 'duplicate', `SAP already has sales order ${existing.number} for this customer's order ${header.documentNumber}. Not creating a duplicate.`)
  }

  const plan = planLines(items, await lookup.customerMaterials(cfg, customer))
  plan.problems.forEach(p => add(null, p.severity, p.code, p.message))
  return { customer, area, plan, problems }
}

/** Creates the sales order. Returns { reference } like "Sales order 247" or "Sales order 247 (credit block)". */
async function submit (cfg, payload, { customer } = {}) {
  const ready = await prepare(cfg, payload, { customer })
  const errors = ready.problems.filter(p => p.severity === 'error')
  if (errors.length || !ready.customer) throw new S4Error(errors.map(p => p.message).join(' ') || 'The SAP customer is not known. Pick it on the review screen.')
  const body = mapSalesOrder(payload.header, ready.plan, { cfg, customer: ready.customer, area: ready.area })
  const created = await client.post(cfg, 'salesOrder', '/A_SalesOrder', body)
  return { reference: `Sales order ${created.SalesOrder}${created.TotalCreditCheckStatus === 'B' ? ' (credit block)' : ''}` }
}

module.exports = { submit, prepare, planLines, pickSalesArea, mapSalesOrder, NAMES }
