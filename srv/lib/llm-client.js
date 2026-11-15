'use strict'
/**
 * LLM client. One function: chat({ messages, tools }) -> { content, toolCalls }.
 * To move to SAP AI Core later, only this file changes.
 *
 * Two modes:
 *   mock  - no network. Used when OPENROUTER_API_KEY is missing or LLM_MOCK=true.
 *           It is canned: it always calls one tool (searchDocuments), then summarises the result.
 *   real  - OpenRouter (OpenAI-compatible chat completions with tool calling).
 *
 * Env vars (never commit them):
 *   LLM_API_KEY          key for the provider (falls back to OPENROUTER_API_KEY)
 *   OPENROUTER_API_KEY   key from openrouter.ai
 *   LLM_MODEL            default openai/gpt-4o-mini (a cheap model with good tool calling)
 *   LLM_MOCK             true to force mock mode
 *   LLM_TIMEOUT_MS       default 30000
 *   LLM_BASE_URL         default https://openrouter.ai/api/v1
 *                        Gemini (Google AI Studio key): https://generativelanguage.googleapis.com/v1beta/openai
 *
 * Messages use the OpenAI shape: { role: system|user|assistant|tool, content, tool_calls?, tool_call_id? }.
 * Tools use { type: 'function', function: { name, description, parameters } }.
 */
const cds = require('@sap/cds')
const strict = require('./strict')
const env = process.env

const apiKey = () => env.LLM_API_KEY || env.OPENROUTER_API_KEY
const mode = () => (env.LLM_MOCK === 'true' || !apiKey() ? 'mock' : 'real')

class LlmError extends Error {}

// ---- mock -------------------------------------------------------------------------------------
function mockChat ({ messages }) {
  const last = messages[messages.length - 1]
  if (last.role !== 'tool') {
    // first turn: ask for the document list, whatever the question is
    return {
      content: null,
      toolCalls: [{ id: 'mock-1', name: 'searchDocuments', arguments: { limit: 10 } }]
    }
  }
  let docs = []
  try { docs = JSON.parse(last.content).documents || [] } catch { /* not a document list */ }
  const refs = docs.slice(0, 3).map(d => `[doc:${d.id}]`).join(' ')
  const cards = docs.slice(0, 3).map(d => d.id).join(', ')
  return {
    content: docs.length
      ? `Mock mode (no AI key set): I found ${docs.length} document(s). ${refs}. This is a canned answer, not a real one.\n[cards: ${cards}]`
      : 'Mock mode (no AI key set): no documents were found. This is a canned answer, not a real one.',
    toolCalls: []
  }
}

// ---- real (OpenRouter) ------------------------------------------------------------------------
async function realChat ({ messages, tools }) {
  const timeout = Number(env.LLM_TIMEOUT_MS) || 30000
  let res
  try {
    res = await fetch((env.LLM_BASE_URL || 'https://openrouter.ai/api/v1') + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey()}` },
      body: JSON.stringify({
        model: env.LLM_MODEL || 'openai/gpt-4o-mini',
        messages,
        tools,
        temperature: 0
      }),
      signal: AbortSignal.timeout(timeout)
    })
  } catch (e) {
    throw new LlmError(e.name === 'TimeoutError' ? 'The AI service took too long to answer.' : 'The AI service could not be reached.')
  }
  if (!res.ok) {
    // the provider's own explanation goes to the server log only (never the key, never to the browser)
    let detail = ''
    try { detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 300) } catch { /* no body */ }
    cds.log('llm').warn(`AI service error ${res.status} for model ${env.LLM_MODEL || 'openai/gpt-4o-mini'}: ${detail}`)
    throw new LlmError(`The AI service returned an error (${res.status}). The server log has the details.`)
  }

  const msg = (await res.json())?.choices?.[0]?.message
  if (!msg) throw new LlmError('The AI service returned an empty answer.')

  const toolCalls = (msg.tool_calls || []).map((tc, i) => {
    let args = {}
    try { args = JSON.parse(tc.function.arguments || '{}') } catch { args = { __invalid: true } }
    return { id: tc.id || `call_${i}`, name: tc.function.name, arguments: args }
  })
  return { content: msg.content || null, toolCalls }
}

async function chat (params) {
  // an LlmError, so ask.js shows this reason to the user instead of a general failure
  if (mode() === 'mock' && strict.on()) throw new LlmError('Ask AI is not switched on for this system: no AI key is set, and STRICT_MODE does not allow sample answers. Ask the administrator.')
  return mode() === 'mock' ? mockChat(params) : realChat(params)
}

module.exports = { chat, mode, LlmError }
