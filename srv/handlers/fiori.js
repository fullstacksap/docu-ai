'use strict'
/**
 * What only the Fiori elements app (app/documents) needs: the fixed value lists and the colour of a stage.
 * The value lists are served from here, not from a table, so the app adds nothing to the database.
 */
const DOC_TYPES = [
  { code: 'invoice', name: 'Supplier invoice' },
  { code: 'purchaseOrder', name: 'Customer purchase order' },
  { code: 'paymentAdvice', name: 'Payment advice' }
]
const STATUSES = ['Uploaded', 'Needs type', 'Extracting', 'Extracted', 'Reviewed', 'Submitted', 'Duplicate', 'Failed'].map(code => ({ code }))
// UI.CriticalityType: 0 neutral, 1 negative, 2 critical, 3 positive
const STAGES = [
  { code: 'extracting', name: 'Extracting', criticality: 0 },
  { code: 'extracted', name: 'No fields yet', criticality: 0 },
  { code: 'needstype', name: 'Needs type', criticality: 2 },
  { code: 'review', name: 'To review', criticality: 2 },
  { code: 'ready', name: 'Ready', criticality: 3 },
  { code: 'submitted', name: 'Submitted', criticality: 3 },
  { code: 'duplicate', name: 'Duplicate', criticality: 1 },
  { code: 'failed', name: 'Failed', criticality: 1 }
]
const CRITICALITY = Object.fromEntries(STAGES.map(s => [s.code, s.criticality]))
const STAGE_NAME = Object.fromEntries(STAGES.map(s => [s.code, s.name]))
const TYPE_NAME = Object.fromEntries(DOC_TYPES.map(t => [t.code, t.name]))

const list = rows => Object.assign([...rows], { $count: rows.length })

module.exports = srv => {
  srv.on('READ', 'DocTypeValues', () => list(DOC_TYPES))
  srv.on('READ', 'StatusValues', () => list(STATUSES))
  srv.on('READ', 'StageValues', () => list(STAGES.map(({ code, name }) => ({ code, name }))))

  srv.after('READ', 'Documents', rows => {
    for (const r of Array.isArray(rows) ? rows : [rows]) {
      if (!r) continue
      if (r.stage !== undefined) { r.stageCriticality = CRITICALITY[r.stage] ?? 0; r.stageName = STAGE_NAME[r.stage] ?? r.stage }
      if (r.docType !== undefined) r.docTypeName = TYPE_NAME[r.docType] ?? r.docType
    }
  })
  return {}
}
