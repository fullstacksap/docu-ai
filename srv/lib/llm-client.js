'use strict'
/**
 * LLM client. One function for the whole app: chat({ messages, tools }) -> { content, toolCalls }.
 * Ask AI (ask.js) and the document classifier (classify.js) call it; nothing else in the app talks to a model.
 *
 * WHICH model answers is decided here, by the settings. provider() returns the first that applies:
 *
 *   scripted  tests only: LLM_MOCK=true AND a test registered a script (_setScript). No network.
 *   (none)    LLM_MOCK=true without a script: every model is off (tests: no call leaves the machine).
 *   aicore    our own model on SAP AI Core: all five AICORE_* settings below are set.
 *   (none)    STRICT_MODE=true and no AI Core: an external key is IGNORED. On a real company system document data
 *             goes to our own model or to none (docs/agent-plan.md, decision D27).
 *   openai    any OpenAI-compatible service with a key: LLM_API_KEY. For local development.
 *   (none)    nothing set.
 *
 * mode() is what the callers ask: 'real' (aicore, openai), 'scripted', or 'mock' = no model. In mock mode chat()
 * refuses; there is no pretend model. ask.js sees that mode and answers from the documents by rules (ask-rules.js).
 *
 * SAP AI Core. ASSUMED SHAPE, NOT VERIFIED: no model is deployed yet (docs/agent-plan.md, section 7). A self-hosted
 * (BYOM) deployment is assumed to serve an OpenAI-compatible API (Ollama, vLLM):
 *   token   POST <AICORE_AUTH_URL>/oauth/token   grant_type=client_credentials
 *   chat    POST <AICORE_API_URL>/v2/inference/deployments/<AICORE_DEPLOYMENT_ID><AICORE_CHAT_PATH>
 *           Authorization: Bearer <token>, AI-Resource-Group: <AICORE_RESOURCE_GROUP>
 * Everything that would change if the assumption is wrong is in the aicore part of this file or a setting.
 *
 * Settings (never commit them):
 *   AICORE_AUTH_URL        "url" of the AI Core service key (with or without /oauth/token)
 *   AICORE_CLIENT_ID       "clientid" of the service key
 *   AICORE_CLIENT_SECRET   "clientsecret" of the service key
 *   AICORE_API_URL         "serviceurls.AI_API_URL" of the service key
 *   AICORE_DEPLOYMENT_ID   id of the running deployment
 *   AICORE_RESOURCE_GROUP  default "default"
 *   AICORE_CHAT_PATH       default /v1/chat/completions
 *   LLM_MODEL              aicore: the name the model server loaded, sent when set. openai: default openai/gpt-4o-mini
 *   LLM_API_KEY            openai: key for the provider (falls back to OPENROUTER_API_KEY)
 *   LLM_BASE_URL           openai: default https://openrouter.ai/api/v1
 *   LLM_TIMEOUT_MS         default 30000; a call can ask for its own (timeoutMs)
 *   LLM_MOCK               true to switch every model off, even when one is configured
 *   LLM_PAUSE_MS           how long the model is left alone after it could not be reached, default 300000 (5 minutes)
 *                          (ASK_MODEL_PAUSE_MS, the earlier name, still works)
 *
 * Messages use the OpenAI shape: { role: system|user|assistant|tool, content, tool_calls?, tool_call_id? }.
 * Tools use { type: 'function', function: { name, description, parameters } }.
 */
const cds = require('@sap/cds')
const strict = require('./strict')

/**
 * Every failure of a model call. kind says what happened, so a caller can decide without reading the message:
 *   unreachable  the service could not be reached       timeout   it took too long
 *   not-running  AI Core has no running deployment       busy      too many requests (429)
 *   refused      the sign-in was not accepted            no-model  no model is configured
 *   tool-text    the model wrote a tool call as text     error     anything else
 */
class LlmError extends Error {
  constructor (message, kind = 'error') { super(message); this.kind = kind }
}
const timeoutOrUnreachable = e => e?.name === 'TimeoutError' ? 'timeout' : 'unreachable'

const log = () => cds.log('llm')
const trimSlash = s => String(s || '').replace(/\/+$/, '')

// ---- which provider -----------------------------------------------------------------------------
const apiKey = env => env.LLM_API_KEY || env.OPENROUTER_API_KEY
const AICORE_NEEDED = ['AICORE_AUTH_URL', 'AICORE_CLIENT_ID', 'AICORE_CLIENT_SECRET', 'AICORE_API_URL', 'AICORE_DEPLOYMENT_ID']
const aicoreSet = env => AICORE_NEEDED.every(k => env[k])

let script = null   // the scripted model of a test (_setScript)

function provider (env = process.env) {
  if (env.LLM_MOCK === 'true') return script ? 'scripted' : null
  if (aicoreSet(env)) return 'aicore'
  if (strict.on(env)) return null
  return apiKey(env) ? 'openai' : null
}

const mode = (env = process.env) => {
  const p = provider(env)
  return p === 'scripted' ? 'scripted' : p ? 'real' : 'mock'
}

/** true when an external key is set but STRICT_MODE keeps it from being used (said once in the start-up log). */
const ignoredKey = (env = process.env) => strict.on(env) && !!apiKey(env) && env.LLM_MOCK !== 'true'

// ---- what every provider's answer goes through ----------------------------------------------------
// Reasoning models write their thinking into the answer. It is not part of the answer and is never kept.
const withoutThinking = text => String(text).replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/^[\s\S]*<\/think>/i, '').trim()

/** A model server without a tool-call parser returns the call as text. That is not an answer for the user. */
function toolCallAsText (content, tools) {
  if (!content || !tools?.length) return false
  if (/^\s*<tool_call>/i.test(content)) return true
  const body = content.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
  if (!body.startsWith('{')) return false
  let obj
  try { obj = JSON.parse(body) } catch { return false }
  const names = tools.map(t => t?.function?.name)
  return !!obj && names.includes(obj.name) && ('arguments' in obj || 'parameters' in obj)
}

/** The provider's message -> { content, toolCalls } as the app uses it. */
function readMessage (msg, tools) {
  if (!msg) throw new LlmError('The AI service returned an empty answer.')
  const toolCalls = (msg.tool_calls || []).map((tc, i) => {
    let args = {}
    try { args = JSON.parse(tc.function.arguments || '{}') } catch { args = { __invalid: true } }
    return { id: tc.id || `call_${i}`, name: tc.function.name, arguments: args }
  })
  const content = typeof msg.content === 'string' ? withoutThinking(msg.content) || null : null
  if (!toolCalls.length && toolCallAsText(content, tools)) {
    throw new LlmError('The AI model did not use tool calling: it wrote the tool call as text. The model server has to be started with tool calling switched on.', 'tool-text')
  }
  return { content, toolCalls }
}

// ---- one HTTP call to an OpenAI-compatible /chat/completions -----------------------------------------
// Some providers now and then write a tool call they cannot read themselves and answer 400 "tool_use_failed".
// Asking again almost always works, so one retry before giving up.
const UNREADABLE_TOOL_CALL = /tool_use_failed|failed to call a function|failed_generation|output_parse_failed/i

/** Returns { status, message } for 2xx, { status, detail } otherwise. Throws LlmError when nothing came back. */
async function post (url, headers, body, { timeout, fetchImpl }) {
  let res
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeout)
    })
  } catch (e) {
    throw new LlmError(e?.name === 'TimeoutError' ? 'The AI service took too long to answer.' : 'The AI service could not be reached.', timeoutOrUnreachable(e))
  }
  if (!res.ok) {
    let detail = ''
    try { detail = (await res.text()).replace(/\s+/g, ' ').slice(0, 300) } catch { /* no body */ }
    return { status: res.status, detail }
  }
  let json
  try { json = await res.json() } catch { json = null }
  return { status: res.status, message: json?.choices?.[0]?.message }
}

function requestBody ({ messages, tools, maxTokens }, model) {
  const body = { messages, tools, temperature: 0 }
  if (model) body.model = model
  if (maxTokens) body.max_tokens = maxTokens
  return body
}

/** The provider's own explanation goes to the server log only: never to the browser, and never a key or a token. */
function refuse (status, detail, what, message, kind = 'error') {
  log().warn(`${what}: error ${status}: ${detail}`)
  return new LlmError(message || `The AI service returned an error (${status}). The server log has the details.`, kind)
}

// ---- provider: openai (any OpenAI-compatible service with a key) -----------------------------------------
async function openaiChat (params, { env, fetchImpl, timeout }) {
  const url = trimSlash(env.LLM_BASE_URL || 'https://openrouter.ai/api/v1') + '/chat/completions'
  const model = env.LLM_MODEL || 'openai/gpt-4o-mini'
  const send = () => post(url, { Authorization: `Bearer ${apiKey(env)}` }, requestBody(params, model), { timeout, fetchImpl })
  let r = await send()
  if (r.status === 400 && UNREADABLE_TOOL_CALL.test(r.detail || '')) {
    log().warn('the model wrote a tool call that could not be read; asking once more')
    r = await send()
  }
  if (r.status >= 300) throw refuse(r.status, r.detail, `AI service, model ${model}`)
  return readMessage(r.message, params.tools)
}

// ---- provider: aicore (our own model on SAP AI Core). Assumed shape, see the top of this file. -------------
const SAFETY_MS = 60 * 1000          // a token is not used in its last minute
const tokens = new Map()             // auth url | client id -> { token, until } or { pending: Promise }

async function fetchToken (env, { fetchImpl, timeout }) {
  const auth = trimSlash(env.AICORE_AUTH_URL)
  const url = /\/oauth\/token$/.test(auth) ? auth : auth + '/oauth/token'
  let res
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: env.AICORE_CLIENT_ID, client_secret: env.AICORE_CLIENT_SECRET }).toString(),
      signal: AbortSignal.timeout(timeout)
    })
  } catch (e) {
    throw new LlmError(e?.name === 'TimeoutError' ? 'SAP AI Core took too long to sign in.' : 'SAP AI Core could not be reached to sign in.', timeoutOrUnreachable(e))
  }
  let json = null
  if (res.ok) { try { json = await res.json() } catch { json = null } }
  if (!res.ok || !json?.access_token) {
    // the answer of a token service can repeat what it was sent: only the status is logged
    log().warn(`SAP AI Core token request failed with status ${res.status}. Check AICORE_AUTH_URL, AICORE_CLIENT_ID and AICORE_CLIENT_SECRET.`)
    throw new LlmError(`Could not sign in to SAP AI Core (${res.status}). Check the AI Core settings.`, 'refused')
  }
  return { token: json.access_token, until: Date.now() + (Number(json.expires_in) || 0) * 1000 - SAFETY_MS }
}

/** The current token, or a new one. Calls that arrive while one is being fetched wait for that same request. */
async function getToken (env, opts) {
  const key = `${trimSlash(env.AICORE_AUTH_URL)}|${env.AICORE_CLIENT_ID}`
  const have = tokens.get(key)
  if (have?.pending) return have.pending
  if (have && Date.now() < have.until) return have.token
  const pending = fetchToken(env, opts).then(
    t => { tokens.set(key, t); return t.token },
    e => { tokens.delete(key); throw e }
  )
  tokens.set(key, { pending })
  return pending
}
const dropToken = env => tokens.delete(`${trimSlash(env.AICORE_AUTH_URL)}|${env.AICORE_CLIENT_ID}`)

async function aicoreChat (params, { env, fetchImpl, timeout }) {
  const api = trimSlash(env.AICORE_API_URL).replace(/\/v2$/, '')
  const url = `${api}/v2/inference/deployments/${encodeURIComponent(env.AICORE_DEPLOYMENT_ID)}${env.AICORE_CHAT_PATH || '/v1/chat/completions'}`
  const group = env.AICORE_RESOURCE_GROUP || 'default'
  const send = async () => post(url, { Authorization: `Bearer ${await getToken(env, { fetchImpl, timeout })}`, 'AI-Resource-Group': group },
    requestBody(params, env.LLM_MODEL), { timeout, fetchImpl })

  let r = await send()
  if (r.status === 401) {   // the token was withdrawn before its time: one new token, one more try
    dropToken(env)
    r = await send()
  }
  if (r.status === 400 && UNREADABLE_TOOL_CALL.test(r.detail || '')) r = await send()
  if (r.status >= 300) {
    const what = `SAP AI Core deployment ${env.AICORE_DEPLOYMENT_ID}`
    if (r.status === 401 || r.status === 403) throw refuse(r.status, r.detail, what, `SAP AI Core did not accept the sign-in (${r.status}). Check the AI Core settings and the resource group.`, 'refused')
    if (r.status === 404) throw refuse(r.status, r.detail, what, 'The AI model is not running: SAP AI Core has no running deployment with this id.', 'not-running')
    if (r.status === 429) throw refuse(r.status, r.detail, what, 'The AI model is busy. Try again in a moment.', 'busy')
    throw refuse(r.status, r.detail, what)
  }
  return readMessage(r.message, params.tools)
}

// ---- provider: scripted (tests only) --------------------------------------------------------------
async function scriptedChat (params) {
  const r = (await script(params)) || {}
  return {
    content: r.content ?? null,
    toolCalls: (r.toolCalls || []).map((tc, i) => ({ id: tc.id || `script_${i}`, name: tc.name, arguments: tc.arguments || {} }))
  }
}

/**
 * @param {{messages: object[], tools?: object[], maxTokens?: number, timeoutMs?: number}} params
 * @param {{env?: object, fetchImpl?: Function}} [opts]  test hooks; the app calls chat(params)
 * @returns {Promise<{content: string|null, toolCalls: {id: string, name: string, arguments: object}[]}>}
 */
async function chat (params, opts = {}) {
  const env = opts.env || process.env
  const ctx = { env, fetchImpl: opts.fetchImpl || globalThis.fetch, timeout: Number(params.timeoutMs) || Number(env.LLM_TIMEOUT_MS) || 30000 }
  switch (provider(env)) {
    case 'scripted': return scriptedChat(params)
    case 'aicore': return aicoreChat(params, ctx)
    case 'openai': return openaiChat(params, ctx)
    // There is no pretend model. ask.js does not get here: it answers by rules instead.
    default: throw new LlmError(ignoredKey(env)
      ? 'No AI model is configured: STRICT_MODE is on, so the external LLM_API_KEY is not used. Only a model on SAP AI Core is.'
      : 'No AI model is configured (no SAP AI Core settings and no LLM_API_KEY).', 'no-model')
  }
}

// ---- the pause after "not reachable" -------------------------------------------------------------
// After "could not be reached", "not running" or "too long" the model is not asked again for a while, so every question
// and every agent run does not wait for the same timeout. One pause for this app instance, shared by Ask AI and the
// agent: the callers ask paused() before a call and hand a failure to notePause(). The classifier does not take part:
// it asks once per upload and falls back to its rules at once.
const PAUSE_KINDS = ['unreachable', 'timeout', 'not-running']
let pauseEnd = 0
const pauseMs = () => Number(process.env.LLM_PAUSE_MS) || Number(process.env.ASK_MODEL_PAUSE_MS) || 5 * 60 * 1000
/** true while the model is paused. */
const paused = () => Date.now() < pauseEnd
/** Pauses the model when this error says it is not there. Returns true when it did. */
function notePause (e) {
  if (!(e instanceof LlmError) || !PAUSE_KINDS.includes(e.kind)) return false
  pauseEnd = Date.now() + pauseMs()
  log().warn(`the AI model is not available (${e.kind}): not asked again for ${Math.round(pauseMs() / 1000)} s`)
  return true
}
const pausedUntil = () => pauseEnd
function _resetPause () { pauseEnd = 0 }

/**
 * Tests only. fn(params) -> { content?, toolCalls?: [{ name, arguments }] }, or throws an LlmError; null removes it.
 * It is used only while LLM_MOCK=true, which also switches every real model off: a script cannot reach production
 * through a setting, and a test with a script can never reach a real model.
 */
function _setScript (fn) { script = typeof fn === 'function' ? fn : null }
function _resetTokens () { tokens.clear() }

module.exports = { chat, mode, provider, ignoredKey, LlmError, paused, notePause, pausedUntil, _setScript, _resetTokens, _resetPause }
