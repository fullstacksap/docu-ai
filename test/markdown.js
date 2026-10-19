'use strict'
/**
 * Test for the Ask AI answer renderer (app/ui5/webapp/model/markdown.js), no server and no browser:
 *   npm run test:markdown
 */
let failures = 0
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`)
  if (!ok) failures++
}

let md
global.sap = { ui: { define: (deps, fn) => { md = fn() } } }
require('../app/ui5/webapp/model/markdown.js')

const id = 'a8d99f5a-f65b-4a55-8cb8-076de822f994'
const cites = [{ documentId: id, label: 'invoice <A>.pdf' }]

const table = md.render('Totals:\n\n| Currency | Total |\n|---|---:|\n| EUR | 1,200.50 |\n| USD | 99 |\n', [])
check('table becomes a table with a header and two rows', /<table/.test(table) && (table.match(/<tr>/g) || []).length === 3, table)
check('numbers are right-aligned', /<td class="num">1,200.50<\/td>/.test(table))
check('text cells are not', /<td>EUR<\/td>/.test(table))

check('bold, italic and code', /<strong>x<\/strong>/.test(md.render('**x**', [])) && /<em>y<\/em>/.test(md.render('say *y* now', [])) && /<code>z<\/code>/.test(md.render('`z`', [])))
check('bullet list', /<ul><li>a<\/li><li>b<\/li><\/ul>/.test(md.render('- a\n- b', [])))
check('numbered list', /<ol><li>a<\/li><li>b<\/li><\/ol>/.test(md.render('1. a\n2. b', [])))
check('heading', /<h3>Title<\/h3>/.test(md.render('# Title', [])))

const link = md.render(`See [doc:${id}] now`, cites)
check('[doc:id] becomes a link with the file name, escaped', link.includes(`href="#/review/${id}"`) && link.includes('invoice &lt;A&gt;.pdf'), link)
check('a bare id also becomes a link', md.render(`see ${id}`, cites).includes(`href="#/review/${id}"`))
check('an id inside a link is not linked twice', (link.match(/<a /g) || []).length === 1)
check('an unknown id still links, as "document"', md.render(`[doc:${id}]`, []).includes('>document</a>'))

// nothing the AI writes may become markup
const evil = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '[click](javascript:alert(1))',
  '| <b>h</b> |\n|---|\n| <img src=x onerror=1> |',
  '```\n<script>alert(2)</script>\n```',
  '**<svg onload=alert(3)>**',
  '# <iframe src=//evil>',
  '- <a href="javascript:1">x</a>'
]
for (const e of evil) {
  const html = md.render(e, cites)
  check(`no raw tag survives: ${e.replace(/\n/g, ' ').slice(0, 40)}`, !/<(script|img|svg|iframe|b|a href="javascript)/i.test(html.replace(/<(\/?)(p|div|table|thead|tbody|tr|th|td|pre|code|ul|ol|li|h\d|strong|em|br|a class="docaiCite")[^>]*>/g, '')), html)
}
check('the user\'s own message is escaped too', !/<script/.test(md.plain('<script>x</script>')) && /<br>/.test(md.plain('a\nb')))
check('empty answer does not break', md.render('', []) === '<div class="docaiMd"></div>')

console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed')
process.exit(failures ? 1 : 0)
