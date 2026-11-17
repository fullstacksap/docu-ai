'use strict'
/**
 * The suggested questions of Ask AI (app/ui5/webapp/model/askSuggest.js), no server and no browser:
 *   npm run test:asksuggest
 *
 * The same module gives the chips under each answer on the Ask AI page, the empty Ask AI page and the Ask AI box on
 * Home. That every suggestion shown WITHOUT a model is really answered by the rules is proved against a running
 * server in test/integration/ask-suggest.test.js; this file checks the shape: how many, which kinds, never a follow-up.
 */
let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}

let s
global.sap = { ui: { define: (deps, fn) => { s = fn() } } }
require('../app/ui5/webapp/model/askSuggest.js')

// "why did X fail", "which fields are flagged on X", "is X ready to submit": need getDocument, i.e. the model (until step 7)
const DOC_SPECIFIC = /^why did |fields are flagged on |^is .* ready to submit/i
// words that only make sense after an earlier answer
const FOLLOW_UP = /\b(those|them|these|that one|the same|the second|the first|it|and what about|what about)\b/i
const allOk = (list, test) => list.every(test)

const DOCS = [
  { fileName: 'invoice-failed-with-a-long-file-name.pdf', stageKey: 'review', failed: true, flaggedCount: 0 },
  { fileName: 'invoice-B.pdf', stageKey: 'review', flaggedCount: 3 },
  { fileName: 'invoice-C.pdf', stageKey: 'ready' },
  { fileName: 'invoice-D.pdf', stageKey: 'submitted' }
]

// ---- Home ---------------------------------------------------------------------------------------
const homeNo = s.forHome({ hasModel: false, docs: DOCS })
check('Home without a model: 2 or 3 suggestions', homeNo.length >= 2 && homeNo.length <= 3, JSON.stringify(homeNo))
check('Home without a model: nothing about one document', allOk(homeNo, q => !DOC_SPECIFIC.test(q)), JSON.stringify(homeNo))
check('Home without a model: what is waiting comes first when something waits', homeNo[0] === s.Q.WAITING, homeNo[0])
check('Home without a model: a failed document leads to the failed list', homeNo.includes(s.Q.FAILED), JSON.stringify(homeNo))
const homeModel = s.forHome({ hasModel: true, docs: DOCS })
check('Home with a model: may ask about one document', homeModel.some(q => DOC_SPECIFIC.test(q)), JSON.stringify(homeModel))
check('Home with a model: long file names are shortened', homeModel.every(q => !q.includes('invoice-failed-with-a-long-file-name.pdf')), JSON.stringify(homeModel))
const homeEmpty = s.forHome({ hasModel: false, docs: [] })
check('Home with no documents: still 2 or 3 general suggestions', homeEmpty.length >= 2 && homeEmpty.length <= 3, JSON.stringify(homeEmpty))

// ---- empty Ask AI page --------------------------------------------------------------------------
const empty = s.forEmpty({ hasModel: false })
check('empty Ask AI page: 4 suggestions (two rows of two)', empty.length === 4, JSON.stringify(empty))
check('empty Ask AI page: nothing about one document', allOk(empty, q => !DOC_SPECIFIC.test(q)))

// ---- under an answer ----------------------------------------------------------------------------
const ranking = s.afterAnswer({ hasModel: false, source: 'rules', intent: 'groups', facts: { group: 'senderName', topSupplier: 'TS Supply Enterprise' }, question: 'Which supplier has the most documents?' })
check('after a supplier ranking: 2 or 3', ranking.length >= 2 && ranking.length <= 3, JSON.stringify(ranking))
check('after a supplier ranking: the documents of the top supplier first', ranking[0] === 'List the documents from TS Supply Enterprise', ranking[0])
check('after a supplier ranking: totals by supplier', ranking.includes(s.Q.TOTAL_BY_SUPPLIER), JSON.stringify(ranking))
check('after a supplier ranking without a model: no "no supplier" question (the rules cannot answer it)', !ranking.includes(s.Q.NO_SUPPLIER), JSON.stringify(ranking))
const rankingModel = s.afterAnswer({ hasModel: true, source: 'rules', intent: 'groups', facts: { group: 'senderName', topSupplier: 'TS Supply Enterprise' }, question: 'Which supplier has the most documents?' })
check('after a supplier ranking with a model: documents with no supplier', rankingModel.includes(s.Q.NO_SUPPLIER), JSON.stringify(rankingModel))
const noTop = s.afterAnswer({ hasModel: false, source: 'rules', intent: 'groups', facts: { group: 'senderName' }, question: 'Which supplier has the most documents?' })
check('a ranking without a top supplier the rules can name: still 2 or 3, none "from undefined"', noTop.length >= 2 && noTop.every(q => !/undefined|null/.test(q)), JSON.stringify(noTop))

const asked = 'What is the total gross amount by currency?'
const afterTotal = s.afterAnswer({ hasModel: false, source: 'rules', intent: 'amount', facts: { group: 'currencyCode', op: 'sum', field: 'grossAmount' }, question: asked })
check('never the question just asked (any case, any spacing)', !afterTotal.some(q => q.toLowerCase() === asked.toLowerCase()), JSON.stringify(afterTotal))
const afterTotal2 = s.afterAnswer({ hasModel: false, source: 'rules', intent: 'amount', facts: { group: 'currencyCode', op: 'sum', field: 'grossAmount' }, question: '  what is the TOTAL gross amount   by currency ' })
check('...also when typed differently', !afterTotal2.some(q => q.toLowerCase() === asked.toLowerCase()), JSON.stringify(afterTotal2))

const ai = s.afterAnswer({ hasModel: true, source: 'ai', intent: null, facts: null, question: 'Why did invoice-A fail?' })
check('after a model answer: 2 or 3 general ones', ai.length >= 2 && ai.length <= 3, JSON.stringify(ai))
const declined = s.afterAnswer({ hasModel: false, source: 'rules', intent: null, facts: null, question: 'How many invoices did Siti change today' })
check('after the help text: 2 or 3 rule questions', declined.length >= 2 && declined.length <= 3, JSON.stringify(declined))

// every combination: shape rules that hold for all of them
const INTENTS = [null, 'amount', 'groups', 'count', 'list']
const GROUPS = [null, 'senderName', 'currencyCode', 'status']
const STATUSES = [null, 'Extracted', 'Reviewed', 'Submitted', 'Failed', 'Duplicate', 'Extracting', 'Uploaded']
const PERIODS = [null, 'today', 'yesterday', 'in the last 7 days', 'this week', 'this month']
const SUPPLIERS = [null, 'TS Supply Enterprise']
let combos = 0; const bad = []
for (const hasModel of [false, true]) {
  for (const intent of INTENTS) {
    for (const group of GROUPS) {
      for (const status of STATUSES) {
        for (const period of PERIODS) {
          for (const supplier of SUPPLIERS) {
            const facts = { group, status, period, supplier, topSupplier: group === 'senderName' ? 'TS Supply Enterprise' : null, op: intent === 'amount' ? 'sum' : null, field: 'grossAmount' }
            const out = s.afterAnswer({ hasModel, source: 'rules', intent, facts, question: 'x' })
            combos++
            if (out.length < 2 || out.length > 3) bad.push(['count', intent, JSON.stringify(facts), out])
            if (new Set(out.map(q => q.toLowerCase())).size !== out.length) bad.push(['duplicate', intent, out])
            if (out.some(q => FOLLOW_UP.test(q))) bad.push(['follow-up', intent, out])
            if (out.some(q => /undefined|null|\(none\)/.test(q))) bad.push(['hole', intent, out])
            if (!hasModel && out.some(q => DOC_SPECIFIC.test(q) || q === s.Q.NO_SUPPLIER)) bad.push(['model-only', intent, out])
          }
        }
      }
    }
  }
}
check(`all ${combos} combinations: 2 or 3, no duplicate, no follow-up, no hole, nothing model-only without a model`, !bad.length, JSON.stringify(bad.slice(0, 3)))

console.log(failures ? `\n${failures} FAILED` : '\nall passed')
process.exit(failures ? 1 : 0)
