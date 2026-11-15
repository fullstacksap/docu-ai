'use strict'
/**
 * LLM client. One function: chat({ messages, tools }) -> { content, toolCalls }.
 * To move to SAP AI Core later, only this file changes.
 *
 * Two modes:
 *   mock  - no AI model: no key is set, or LLM_MOCK=true. Nothing is called and nothing is made up here.
 *           ask.js sees this mode and answers from the documents with fixed rules (ask-rules.js) instead of calling chat().
 *   real  - OpenRouter (OpenAI-compatible chat completions with tool calling).
 *
 * Env vars (never commit them):
 *   LLM_API_KEY          key for the provider (falls back to OPENROUTER_API_KEY)
 *   OPENROUTER_API_KEY   key from openrouter.ai
 *   LLM_MODEL            default openai/gpt-4o-mini (a cheap model with good tool calling)
 *   LLM_MOCK             true to switch the AI model off even when a key is set (tests: no call leaves the machine)
 *   LLM_TIMEOUT_MS       default 30000
 *   LLM_BASE_URL         default https://openrouter.ai/api/v1
 *                        Gemini (Google AI Studio key): https://generativelanguage.googleapis.com/v1beta/openai
 *
 * Messages use the OpenAI shape: { role: system|user|assistant|tool, content, tool_calls?, tool_call_id? }.
 * Tools use { type: 'function', function: { name, description, parameters } }.
 */
const cds = require('@sap/cds')
const env = process.env

const apiKey = () => env.LLM_API_KEY || env.OPENROUTER_API_KEY
const mode = () => (env.LLM_MOCK === 'true' || !apiKey() ? 'mock' : 'real')

class LlmError extends Error {}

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
  // There is no pretend model: without a key this refuses. ask.js does not get here, it answers by rules instead.
  if (mode() === 'mock') throw new LlmError('No AI model is configured (no LLM_API_KEY is set).')
  return realChat(params)
}

module.exports = { chat, mode, LlmError }
