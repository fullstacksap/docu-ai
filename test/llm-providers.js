'use strict'
/**
 * srv/lib/llm-client.js: which provider answers, and what every provider has in common. Plain node, no server.
 *   npm run test:llm
 *
 * No AI service is called: the requests go to a fake fetch, to a scripted model, or to a dead local port.
 *   provider()  'aicore' | 'openai' | 'scripted' | null
 *   mode()      'real' (aicore, openai) | 'scripted' | 'mock' (no model: Ask AI answers by rules)
 */
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }

for (const k of Object.keys(process.env)) if (/^(AICORE_|LLM_|OPENROUTER_|STRICT_MODE$)/.test(k)) delete process.env[k]
const llm = require('../srv/lib/llm-client')
const failed = async p => { try { await p; return null } catch (e) { return e } }

const AICORE = { AICORE_API_URL: 'https://aicore.example', AICORE_AUTH_URL: 'https://auth.example', AICORE_CLIENT_ID: 'cid', AICORE_CLIENT_SECRET: 'sec', AICORE_DEPLOYMENT_ID: 'd1' }
const KEY = { LLM_API_KEY: 'k-external' }
const hi = { messages: [{ role: 'user', content: 'hi' }] }

/** A fetch that answers from a list and records what it was sent. */
function fakeFetch (...replies) {
  const calls = []
  const fn = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) })
    const r = replies.length > 1 ? replies.shift() : replies[0]
    if (r instanceof Error) throw r
    const status = r.status || 200
    return { ok: status < 300, status, text: async () => r.text || '', json: async () => ({ choices: [{ message: r.message || r }] }) }
  }
  fn.calls = calls
  return fn
}

// A test that stops half-way must not look like a pass: the exit code is 1 until the last line is reached.
// (The timer of AbortSignal.timeout does not keep node alive, so the fake "slow" fetch below needs the interval.)
process.exitCode = 1
const alive = setInterval(() => {}, 1000)

;(async () => {
  if (typeof llm.provider !== 'function') { check('llm-client has provider()', false); console.log('\n1 FAILED'); process.exit(1) }

  // ---- 1. which provider -------------------------------------------------------------------------
  const cases = [
    ['nothing set', {}, null, 'mock'],
    ['an external key', KEY, 'openai', 'real'],
    ['the OpenRouter key', { OPENROUTER_API_KEY: 'k' }, 'openai', 'real'],
    ['complete AI Core settings', AICORE, 'aicore', 'real'],
    ['AI Core and an external key: AI Core wins', { ...AICORE, ...KEY }, 'aicore', 'real'],
    ['AI Core settings with one missing: not AI Core', { ...AICORE, AICORE_CLIENT_SECRET: '', ...KEY }, 'openai', 'real'],
    ['AI Core settings with one missing and no key', { ...AICORE, AICORE_DEPLOYMENT_ID: '' }, null, 'mock'],
    ['LLM_MOCK=true switches every model off', { ...AICORE, ...KEY, LLM_MOCK: 'true' }, null, 'mock'],
    // decision D27: on a real company system only our own model on AI Core may be used
    ['STRICT_MODE and an external key: ignored', { ...KEY, STRICT_MODE: 'true' }, null, 'mock'],
    ['STRICT_MODE and AI Core', { ...AICORE, STRICT_MODE: 'true' }, 'aicore', 'real'],
    ['STRICT_MODE, AI Core and an external key: AI Core', { ...AICORE, ...KEY, STRICT_MODE: 'true' }, 'aicore', 'real']
  ]
  for (const [name, env, provider, mode] of cases) {
    check(`provider: ${name} -> ${provider} / ${mode}`, llm.provider(env) === provider && llm.mode(env) === mode, `${llm.provider(env)} / ${llm.mode(env)}`)
  }
  check('ignoredKey says when STRICT_MODE made it ignore an external key', llm.ignoredKey({ ...KEY, STRICT_MODE: 'true' }) === true && llm.ignoredKey(KEY) === false && llm.ignoredKey({ STRICT_MODE: 'true' }) === false && llm.ignoredKey({ ...AICORE, ...KEY, STRICT_MODE: 'true' }) === true)

  // ---- 2. no model -------------------------------------------------------------------------------
  let f = fakeFetch({ content: 'never' })
  let e = await failed(llm.chat(hi, { env: {}, fetchImpl: f }))
  check('no model: chat refuses and nothing is sent', e instanceof llm.LlmError && /No AI model is configured/.test(e.message) && f.calls.length === 0, e && e.message)
  check('...with kind "no-model"', e && e.kind === 'no-model', e && e.kind)
  e = await failed(llm.chat(hi, { env: { ...KEY, STRICT_MODE: 'true', LLM_BASE_URL: 'https://external.example/v1' }, fetchImpl: f }))
  check('STRICT_MODE with an external key: chat refuses and nothing is sent to it', e instanceof llm.LlmError && f.calls.length === 0, e && e.message)
  e = await failed(llm.chat(hi, { env: { ...KEY, LLM_MOCK: 'true' }, fetchImpl: f }))
  check('LLM_MOCK=true with a key: chat refuses and nothing is sent', e instanceof llm.LlmError && f.calls.length === 0, e && e.message)

  // ---- 3. the OpenAI-compatible provider (what the app used until now) -------------------------------
  const OPENAI = { ...KEY, LLM_BASE_URL: 'https://llm.example/v1/', LLM_MODEL: 'test-model' }
  f = fakeFetch({ content: 'hello' })
  let r = await llm.chat({ ...hi, tools: [{ type: 'function', function: { name: 't', parameters: {} } }], maxTokens: 60 }, { env: OPENAI, fetchImpl: f })
  let c = f.calls[0]
  check('openai: URL is base + /chat/completions (no double slash)', c.url === 'https://llm.example/v1/chat/completions', c.url)
  check('openai: bearer key, model, temperature 0, tools, max_tokens', c.init.headers.Authorization === 'Bearer k-external' && c.body.model === 'test-model' && c.body.temperature === 0 && c.body.tools.length === 1 && c.body.max_tokens === 60, JSON.stringify(c.body))
  check('openai: the answer in the app shape', r.content === 'hello' && Array.isArray(r.toolCalls) && r.toolCalls.length === 0, JSON.stringify(r))
  f = fakeFetch({ content: 'x' })
  await llm.chat(hi, { env: KEY, fetchImpl: f })
  check('openai: the defaults are unchanged (OpenRouter, gpt-4o-mini, no max_tokens)', f.calls[0].url === 'https://openrouter.ai/api/v1/chat/completions' && f.calls[0].body.model === 'openai/gpt-4o-mini' && !('max_tokens' in f.calls[0].body), f.calls[0].url)

  // ---- 4. what every provider's answer goes through --------------------------------------------------
  f = fakeFetch({ content: '<think>The user greets me. I should greet back.</think>\n\nHello.' })
  r = await llm.chat(hi, { env: OPENAI, fetchImpl: f })
  check('the model\'s <think> text is removed from the answer', r.content === 'Hello.', JSON.stringify(r.content))
  f = fakeFetch({ content: '<think>only thinking</think>', tool_calls: [{ id: 'a', function: { name: 't', arguments: '{"x":1}' } }] })
  r = await llm.chat(hi, { env: OPENAI, fetchImpl: f })
  check('...and an answer that was only thinking is empty, with the tool call kept', r.content === null && r.toolCalls[0].name === 't' && r.toolCalls[0].arguments.x === 1, JSON.stringify(r))
  f = fakeFetch({ content: null, tool_calls: [{ function: { name: 't', arguments: '{not json' } }] })
  r = await llm.chat(hi, { env: OPENAI, fetchImpl: f })
  check('tool arguments that are not JSON are marked, not thrown', r.toolCalls[0].arguments.__invalid === true && r.toolCalls[0].id === 'call_0', JSON.stringify(r))

  const tools = [{ type: 'function', function: { name: 'searchDocuments', parameters: {} } }]
  for (const [name, content] of [
    ['a <tool_call> tag', '<tool_call>{"name":"searchDocuments","arguments":{"limit":3}}</tool_call>'],
    ['bare JSON naming an offered tool', '{"name": "searchDocuments", "arguments": {"limit": 3}}'],
    ['the same with "parameters"', '```json\n{"name":"searchDocuments","parameters":{}}\n```']
  ]) {
    e = await failed(llm.chat({ ...hi, tools }, { env: OPENAI, fetchImpl: fakeFetch({ content }) }))
    check(`a tool call written as text (${name}) is an error, not an answer`, e instanceof llm.LlmError && /tool calling/i.test(e.message), e ? e.message : 'no error')
  }
  r = await llm.chat({ ...hi, tools }, { env: OPENAI, fetchImpl: fakeFetch({ content: '{"name":"somethingElse","arguments":{}}' }) })
  check('JSON that names no offered tool is an ordinary answer', typeof r.content === 'string')
  r = await llm.chat(hi, { env: OPENAI, fetchImpl: fakeFetch({ content: '{"docType":"invoice","confidence":0.9}' }) })
  check('a JSON answer when no tools were offered is an ordinary answer (the classifier)', r.content === '{"docType":"invoice","confidence":0.9}')

  // ---- 5. failures ----------------------------------------------------------------------------------
  f = fakeFetch({ status: 400, text: '{"error":{"code":"tool_use_failed","message":"Failed to call a function"}}' }, { content: 'second try' })
  r = await llm.chat({ ...hi, tools }, { env: OPENAI, fetchImpl: f }).catch(err => err)
  check('a tool call the provider could not read (400 tool_use_failed) is asked once more', r.content === 'second try' && f.calls.length === 2, r instanceof Error ? r.message : `${f.calls.length} call(s)`)
  f = fakeFetch({ status: 400, text: 'tool_use_failed' }, { status: 400, text: 'tool_use_failed' }, { content: 'third' })
  e = await failed(llm.chat({ ...hi, tools }, { env: OPENAI, fetchImpl: f }))
  check('...once, not for ever', e instanceof llm.LlmError && f.calls.length === 2, `${f.calls.length} call(s)`)
  f = fakeFetch({ status: 500, text: 'the key is k-external' })
  e = await failed(llm.chat(hi, { env: OPENAI, fetchImpl: f }))
  check('another error is not retried, and the provider\'s text is not passed on', e instanceof llm.LlmError && /\(500\)/.test(e.message) && !/k-external/.test(e.message) && f.calls.length === 1, e && e.message)
  check('...kind "error"', e && e.kind === 'error', e && e.kind)
  e = await failed(llm.chat(hi, { env: OPENAI, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ choices: [] }) }) }))
  check('an empty answer is an LlmError', e instanceof llm.LlmError && /empty answer/.test(e.message), e && e.message)

  const slow = (url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason)))
  let t = Date.now()
  e = await failed(llm.chat({ ...hi, timeoutMs: 80 }, { env: OPENAI, fetchImpl: slow }))
  check('timeoutMs of the call is used', e instanceof llm.LlmError && /too long/.test(e.message) && Date.now() - t < 2000, `${e && e.message} after ${Date.now() - t} ms`)
  check('...kind "timeout"', e && e.kind === 'timeout', e && e.kind)
  t = Date.now()
  e = await failed(llm.chat(hi, { env: { ...OPENAI, LLM_TIMEOUT_MS: '80' }, fetchImpl: slow }))
  check('else LLM_TIMEOUT_MS', e instanceof llm.LlmError && /too long/.test(e.message) && Date.now() - t < 2000, `${e && e.message} after ${Date.now() - t} ms`)
  // a dead local port, with the real fetch: nothing listens there, so nothing can be reached and nothing leaves the machine
  e = await failed(llm.chat(hi, { env: { ...KEY, LLM_BASE_URL: 'http://127.0.0.1:1' } }))
  check('a provider that cannot be reached is an LlmError in plain words', e instanceof llm.LlmError && /could not be reached/.test(e.message), e && e.message)
  check('...kind "unreachable"', e && e.kind === 'unreachable', e && e.kind)
  check('an LlmError made without a kind has kind "error"', new llm.LlmError('x').kind === 'error' && new llm.LlmError('x', 'busy').kind === 'busy')

  // ---- 5b. the pause after "model not reachable", shared by Ask AI and the agent (build step 5a) --------
  llm._resetPause()
  check('no pause at the start', llm.paused() === false)
  for (const kind of ['busy', 'refused', 'error', 'tool-text', 'no-model']) check(`a "${kind}" error does not pause`, llm.notePause(new llm.LlmError('x', kind)) === false && llm.paused() === false)
  check('an error that is not an LlmError does not pause', llm.notePause(new Error('x')) === false && llm.paused() === false)
  process.env.LLM_PAUSE_MS = '80'
  for (const kind of ['unreachable', 'timeout', 'not-running']) {
    llm._resetPause()
    check(`a "${kind}" error pauses the model`, llm.notePause(new llm.LlmError('x', kind)) === true && llm.paused() === true)
  }
  await new Promise(r => setTimeout(r, 120))
  check('...for LLM_PAUSE_MS, then it is asked again', llm.paused() === false)
  delete process.env.LLM_PAUSE_MS
  process.env.ASK_MODEL_PAUSE_MS = '80'
  llm.notePause(new llm.LlmError('x', 'unreachable'))
  await new Promise(r => setTimeout(r, 120))
  check('ASK_MODEL_PAUSE_MS (the earlier name) still works', llm.paused() === false)
  delete process.env.ASK_MODEL_PAUSE_MS
  llm.notePause(new llm.LlmError('x', 'unreachable'))
  check('default: 5 minutes', llm.pausedUntil() - Date.now() > 4.9 * 60 * 1000, String(llm.pausedUntil() - Date.now()))
  llm._resetPause()

  // ---- 6. the scripted model (tests only) -----------------------------------------------------------
  const sent = []
  const script = async params => { sent.push(params); return { content: 'scripted answer', toolCalls: [] } }
  llm._setScript(script)
  check('a script without LLM_MOCK=true changes nothing', llm.provider({}) === null && llm.provider(KEY) === 'openai' && llm.provider(AICORE) === 'aicore')
  check('LLM_MOCK=true and a script: the scripted model', llm.provider({ LLM_MOCK: 'true' }) === 'scripted' && llm.mode({ LLM_MOCK: 'true' }) === 'scripted')
  check('...also in STRICT_MODE and next to real settings (a test never reaches a real model)', llm.provider({ ...AICORE, ...KEY, STRICT_MODE: 'true', LLM_MOCK: 'true' }) === 'scripted')
  f = fakeFetch({ content: 'never' })
  r = await llm.chat({ ...hi, tools }, { env: { ...KEY, LLM_MOCK: 'true' }, fetchImpl: f })
  check('chat answers from the script and sends nothing', r.content === 'scripted answer' && f.calls.length === 0 && sent.length === 1 && sent[0].messages[0].content === 'hi' && sent[0].tools.length === 1, JSON.stringify(r))
  llm._setScript(() => ({ toolCalls: [{ name: 't', arguments: { a: 1 } }] }))
  r = await llm.chat(hi, { env: { LLM_MOCK: 'true' } })
  check('a scripted tool call gets the app shape (content null, an id)', r.content === null && r.toolCalls[0].name === 't' && r.toolCalls[0].arguments.a === 1 && typeof r.toolCalls[0].id === 'string', JSON.stringify(r))
  llm._setScript(() => { throw new llm.LlmError('The AI service took too long to answer.') })
  e = await failed(llm.chat(hi, { env: { LLM_MOCK: 'true' } }))
  check('a script can fail like a model', e instanceof llm.LlmError && /too long/.test(e.message))
  llm._setScript(null)
  check('without a script LLM_MOCK=true is "no model" again', llm.provider({ LLM_MOCK: 'true' }) === null && llm.mode({ LLM_MOCK: 'true' }) === 'mock')

  clearInterval(alive)
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})().catch(e => { console.log('FAIL  the test ran to the end  -> ' + (e && e.stack)); process.exit(1) })
