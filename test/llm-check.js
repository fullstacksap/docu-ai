'use strict'
/**
 * Checks the configured AI provider: is the key accepted, how fast is it, and does the model call tools?
 *   npm run check:llm
 * Uses the same settings as the app (.env): LLM_API_KEY, LLM_BASE_URL, LLM_MODEL.
 * To compare providers without editing .env, set the variables on the command line:
 *   LLM_API_KEY=... LLM_BASE_URL=https://api.groq.com/openai/v1 LLM_MODEL=<model> npm run check:llm
 * It makes 2 small calls. It never prints the key.
 */
const cds = require('@sap/cds')
void cds.env // loads .env into process.env
const llm = require('../srv/lib/llm-client')

const tools = [{
  type: 'function',
  function: {
    name: 'searchDocuments',
    description: 'List the documents. Returns their count and file names.',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } }, additionalProperties: false }
  }
}]

;(async () => {
  const env = process.env
  console.log(`mode:  ${llm.mode()}   provider: ${llm.provider() || 'none'}`)
  if (llm.mode() === 'mock') { console.log('No key is set (or LLM_MOCK=true), so there is nothing to check. Set LLM_API_KEY in .env.'); process.exit(1) }
  if (llm.provider() === 'aicore') {
    console.log(`model: ${env.LLM_MODEL || '(LLM_MODEL not set: no model name is sent)'}`)
    console.log(`SAP AI Core deployment ${env.AICORE_DEPLOYMENT_ID}, resource group ${env.AICORE_RESOURCE_GROUP || 'default'}, path ${env.AICORE_CHAT_PATH || '/v1/chat/completions'}\n`)
  } else {
    console.log(`model: ${env.LLM_MODEL || 'openai/gpt-4o-mini'}`)
    console.log(`url:   ${env.LLM_BASE_URL || 'https://openrouter.ai/api/v1'}\n`)
  }

  const messages = [
    { role: 'system', content: 'Answer only from the tools. Never guess.' },
    { role: 'user', content: 'How many documents are there?' }
  ]
  let ok = true
  try {
    let t = Date.now()
    const r1 = await llm.chat({ messages, tools })
    const ms1 = Date.now() - t
    const call = r1.toolCalls[0]
    console.log(`1. asks for the tool:  ${call ? 'YES  ' + call.name + ' ' + JSON.stringify(call.arguments) : 'NO (answered without looking: ' + String(r1.content).slice(0, 80) + ')'}   ${ms1} ms`)
    if (!call) ok = false
    if (call) {
      messages.push({ role: 'assistant', content: r1.content, tool_calls: [{ id: call.id, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] })
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify({ total: 3, documents: [{ fileName: 'a.pdf' }, { fileName: 'b.pdf' }, { fileName: 'c.pdf' }] }) })
      t = Date.now()
      const r2 = await llm.chat({ messages, tools })
      const ms2 = Date.now() - t
      const answer = String(r2.content || '')
      const right = /\b3\b|three/i.test(answer)
      console.log(`2. answers from result: ${right ? 'YES' : 'NO'}   ${ms2} ms   "${answer.slice(0, 100).replace(/\n/g, ' ')}"`)
      if (!right) ok = false
      console.log(`\ntotal for one question: about ${ms1 + ms2} ms`)
    }
  } catch (e) {
    console.log('FAILED: ' + e.message + '\n(the server-side detail is in the [llm] log line above)')
    process.exit(1)
  }
  console.log(ok ? '\nOK: this provider and model work for Ask AI.' : '\nNot good: the model did not use the tool correctly.')
  process.exit(ok ? 0 : 1)
})()
