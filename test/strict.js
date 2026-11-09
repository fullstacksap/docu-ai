'use strict'
// STRICT_MODE: with nothing configured, DOX, SAP submit and Ask AI refuse instead of returning sample data.
process.env.STRICT_MODE = 'true'
for (const k of ['DOX_URL', 'DOX_CLIENT_ID', 'LLM_API_KEY', 'OPENROUTER_API_KEY', 'S4_GROW_URL', 'S4_RISE_URL']) delete process.env[k]
const dox = require('../srv/lib/dox')
const s4 = require('../srv/lib/s4')
const llm = require('../srv/lib/llm-client')
const { check: validateDoc } = require('../srv/lib/validation')

let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }
const rejects = async (fn, re) => { try { await fn(); return null } catch (e) { return re.test(e.message) ? e.message : null } }

;(async () => {
  check('extraction refuses (no sample invoice)', !!(await rejects(() => dox.extract(Buffer.from('x'), { fileName: 'a.pdf' }), /not configured/)))
  check('submit refuses (no fake MOCK reference)', !!(await rejects(() => s4.submit({ header: {}, items: [] }, 'k'), /not configured/)))
  check('Ask AI refuses (no canned answer)', !!(await rejects(() => llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] }), /not switched on/)))
  const refused = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] }).catch(e => e)
  check('...and the reason reaches the user (an LlmError, which ask.js shows)', refused instanceof llm.LlmError, refused && refused.message)
  delete process.env.STRICT_MODE
  const demo = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [] })
  check('without STRICT_MODE the demo answer still works', demo.toolCalls.length === 1)
  process.env.STRICT_MODE = 'true'
  const v = await validateDoc('invoice', [], { target: 'Grow' })
  check('validation still runs format checks without fake SAP data', typeof v.valid === 'boolean' && Array.isArray(v.issues))
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})()
