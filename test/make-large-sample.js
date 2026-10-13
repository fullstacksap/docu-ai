'use strict'
/**
 * Writes a big fake DOX result so you can see how the review screen copes with size:
 * 10 pages, ~140 header fields and 120 line items. (Values are made up.)
 *
 *   npm run sample:large
 *   PowerShell:  $env:DOX_MOCK_SAMPLE="test-data/large-sample-dox-job.json"; npm start
 *   then upload any PDF with 10 or more pages (boxes on pages the PDF does not have are skipped).
 */
const fs = require('fs')
const path = require('path')
const base = JSON.parse(fs.readFileSync(path.join(__dirname, '../test-data/sample-dox-job.json'), 'utf8'))

let seed = 7
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647
const conf = () => {
  const r = rnd()
  return r < 0.08 ? 0.2 + rnd() * 0.3 : r < 0.25 ? 0.52 + rnd() * 0.27 : 0.8 + rnd() * 0.2
}
const box = () => ({ x: +(0.05 + rnd() * 0.7).toFixed(4), y: +(0.05 + rnd() * 0.88).toFixed(4), w: +(0.08 + rnd() * 0.18).toFixed(4), h: 0.018 })
const field = (name, category, type, value, page) => ({ name, category, type, value, rawValue: String(value ?? ''), page, confidence: value == null ? null : +conf().toFixed(4), coordinates: value == null ? undefined : box() })

const headerFields = [...base.extraction.headerFields]
const cats = ['details', 'document', 'sender', 'payment', 'amounts']
for (let i = 1; i <= 120; i++) {
  const empty = i % 4 === 0
  headerFields.push(field(`customField${i}`, cats[i % cats.length], 'string', empty ? null : `Value ${i}`, 1 + (i % 10)))
}

const lineItems = []
for (let n = 1; n <= 120; n++) {
  const page = 1 + Math.floor((n - 1) / 12)
  lineItems.push([
    field('description', 'details', 'string', `Item number ${n}`, page),
    field('materialNumber', 'details', 'string', String(100000000 + n), page),
    field('quantity', 'details', 'number', String(1 + (n % 9)), page),
    field('unitOfMeasure', 'details', 'string', 'EA', page),
    field('unitPrice', 'details', 'number', String(+(1 + rnd() * 50).toFixed(2)), page),
    field('netAmount', 'amounts', 'number', String(+(1 + rnd() * 400).toFixed(2)), page)
  ])
}

const out = { ...base, extraction: { headerFields, lineItems }, pageCount: 10 }
const file = path.join(__dirname, '../test-data/large-sample-dox-job.json')
fs.writeFileSync(file, JSON.stringify(out))
console.log(`Wrote ${file}: ${headerFields.length} header fields, ${lineItems.length} line items`)
