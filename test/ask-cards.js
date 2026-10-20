'use strict'
// Pure checks for the cards the Ask AI answer can carry (no server needed): node test/ask-cards.js
const { takeCards, remember } = require('../srv/lib/ask')

let failures = 0
const check = (name, ok, detail = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  -> ' + detail : ''}`); if (!ok) failures++ }

const A = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const B = 'bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const GHOST = 'cccccccc-3333-4333-8333-cccccccccccc'
const seen = new Map()
remember(seen, { id: A, fileName: 'TEMP TEST.pdf', status: 'Failed', uploaded: '2026-10-19T08:00:00Z' })
remember(seen, { id: B, fileName: 'invoice-B.pdf', status: 'Extracted', senderName: 'ACME', grossAmount: '120.50', currencyCode: 'EUR' })

let r = takeCards(`There are 2 documents.\n[cards: ${A}, ${B}]`, seen)
check('the cards line is removed from the text', r.text === 'There are 2 documents.', JSON.stringify(r.text))
check('both ids become cards, in order', r.cards.length === 2 && r.cards[0].documentId === A && r.cards[1].documentId === B)
check('a card carries file name and status', r.cards[0].fileName === 'TEMP TEST.pdf' && r.cards[0].status === 'Failed')
check('supplier and amount are filled when known', r.cards[1].supplier === 'ACME' && r.cards[1].amount === '120.50 EUR')

r = takeCards(`One.\n[cards: ${A}, ${GHOST}]`, seen)
check('an id no tool returned never becomes a card', r.cards.length === 1 && r.cards[0].documentId === A)

r = takeCards(`One.\n[cards: ${A}, ${A.toUpperCase()}]`, seen)
check('the same document is not shown twice', r.cards.length === 1)

r = takeCards('There are 2 documents.', seen)
check('no cards line means no cards', r.cards.length === 0 && r.text === 'There are 2 documents.')

const many = new Map()
for (let i = 0; i < 15; i++) remember(many, { id: `00000000-0000-4000-8000-0000000000${String(i).padStart(2, '0')}`, fileName: `f${i}.pdf`, status: 'Extracted' })
r = takeCards(`List.\n[cards: ${[...many.keys()].join(', ')}]`, many)
check('at most 10 cards', r.cards.length === 10, String(r.cards.length))

r = takeCards('[cards: ' + A + ']', seen)
check('text can end up empty when only the cards line was sent', r.text === '' && r.cards.length === 1)

console.log(failures ? `\n${failures} check(s) FAILED` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
