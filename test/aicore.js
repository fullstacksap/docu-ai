'use strict'
/**
 * The SAP AI Core provider of srv/lib/llm-client.js, against a fake AI Core on localhost. No AI service is called.
 *   npm run test:aicore
 *
 * ASSUMED SHAPE, NOT VERIFIED (docs/agent-plan.md, section 7): no model is deployed on AI Core yet. This test proves
 * that the client does what the plan assumes a self-hosted (BYOM) deployment needs:
 *   - an OAuth client-credentials token from <auth url>/oauth/token
 *   - Authorization: Bearer <token> and AI-Resource-Group on every call
 *   - an OpenAI-compatible /v1/chat/completions under <AI_API_URL>/v2/inference/deployments/<id>
 *   - `model` in the body (what Ollama and vLLM need)
 * It does not prove that the assumption is right. The path after the deployment id is a setting (AICORE_CHAT_PATH).
 */
const http = require('http')
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }

const SECRET = 'S3CR3T-VALUE-DO-NOT-LOG'
const seen = { tokenCalls: 0, tokenBodies: [], chat: [] }
const fake = { expiresIn: 3600, tokenStatus: 200, tokenDelayMs: 0, chatStatus: [], reply: null }
const TOOL_CALL = { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'searchDocuments', arguments: '{"limit":3}' } }] }

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url === '/oauth/token') {
      seen.tokenCalls++
      seen.tokenBodies.push(body)
      return setTimeout(() => {
        res.statusCode = fake.tokenStatus
        res.end(JSON.stringify(fake.tokenStatus === 200 ? { access_token: `tok-${seen.tokenCalls}`, expires_in: fake.expiresIn } : { error: 'unauthorized', error_description: `bad secret ${SECRET}` }))
      }, fake.tokenDelayMs)
    }
    seen.chat.push({ url: req.url, auth: req.headers.authorization, rg: req.headers['ai-resource-group'], body: JSON.parse(body) })
    const status = fake.chatStatus.shift() || 200
    res.statusCode = status
    res.end(JSON.stringify(status === 200 ? { choices: [{ message: fake.reply || TOOL_CALL }] } : { error: { message: 'no' } }))
  })
})

// everything the client writes to the log while the test runs, to check that no secret and no token is in it
let logged = ''
for (const stream of [process.stdout, process.stderr]) {
  const write = stream.write.bind(stream)
  stream.write = (chunk, ...rest) => { logged += String(chunk); return write(chunk, ...rest) }
}

server.listen(0, '127.0.0.1', async () => {
  const base = `http://127.0.0.1:${server.address().port}`
  for (const k of Object.keys(process.env)) if (/^(AICORE_|LLM_|OPENROUTER_|STRICT_MODE$)/.test(k)) delete process.env[k]
  const AICORE = {
    AICORE_API_URL: base + '/', AICORE_AUTH_URL: base, AICORE_CLIENT_ID: 'cid', AICORE_CLIENT_SECRET: SECRET,
    AICORE_DEPLOYMENT_ID: 'd123', AICORE_RESOURCE_GROUP: 'rg-demo'
  }
  Object.assign(process.env, AICORE, { LLM_API_KEY: 'should-not-be-used', LLM_MODEL: 'qwen-test' })
  const llm = require('../srv/lib/llm-client')
  const hi = { messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'searchDocuments', parameters: {} } }] }
  const failed = async p => { try { await p; return null } catch (e) { return e } }
  const last = () => seen.chat[seen.chat.length - 1]

  try {
    // ---- which provider
    check('AI Core is chosen over an external key, and the mode is real', llm.provider && llm.provider() === 'aicore' && llm.mode() === 'real', llm.provider && llm.provider())

    // ---- one call
    const r1 = await llm.chat(hi)
    const c = seen.chat[0]
    check('the token is requested with client credentials', /grant_type=client_credentials/.test(seen.tokenBodies[0]) && /client_id=cid/.test(seen.tokenBodies[0]))
    check('calls /v1/chat/completions under the deployment', c.url === '/v2/inference/deployments/d123/v1/chat/completions', c.url)
    check('sends the bearer token and the resource group', c.auth === 'Bearer tok-1' && c.rg === 'rg-demo', `${c.auth} ${c.rg}`)
    check('sends the model name (LLM_MODEL), temperature 0 and the tools', c.body.model === 'qwen-test' && c.body.temperature === 0 && c.body.tools.length === 1, JSON.stringify(c.body).slice(0, 120))
    check('never sends the external key', !JSON.stringify(seen.chat).includes('should-not-be-used'))
    check('the tool call comes back in the app shape', r1.toolCalls[0].name === 'searchDocuments' && r1.toolCalls[0].arguments.limit === 3 && r1.toolCalls[0].id === 'c1')

    // ---- the token
    await llm.chat({ messages: [{ role: 'user', content: 'again' }] })
    check('the token is reused', seen.tokenCalls === 1, `token calls: ${seen.tokenCalls}`)

    llm._resetTokens()
    fake.tokenDelayMs = 50
    let before = seen.tokenCalls
    await Promise.all(Array.from({ length: 10 }, () => llm.chat(hi)))
    fake.tokenDelayMs = 0
    check('ten calls at once ask for one token', seen.tokenCalls - before === 1, `token calls: ${seen.tokenCalls - before}`)

    llm._resetTokens()
    fake.expiresIn = 30   // less than the safety margin: counts as expired at once
    await llm.chat(hi)
    before = seen.tokenCalls
    await llm.chat(hi)
    fake.expiresIn = 3600
    check('a token that is about to expire is not reused', seen.tokenCalls - before === 1, `token calls: ${seen.tokenCalls - before}`)

    llm._resetTokens()
    await llm.chat(hi)
    before = seen.tokenCalls
    const chats = seen.chat.length
    fake.chatStatus = [401]
    const r401 = await failed(llm.chat(hi))
    check('a 401 from the deployment: a new token, one retry, then the answer', !r401 && seen.tokenCalls - before === 1 && seen.chat.length - chats === 2 && last().auth === `Bearer tok-${seen.tokenCalls}`, r401 ? r401.message : `token calls ${seen.tokenCalls - before}, chat calls ${seen.chat.length - chats}`)

    fake.chatStatus = [401, 401]
    const still401 = await failed(llm.chat(hi))
    check('a second 401 is an error, not a loop', still401 instanceof llm.LlmError && /did not accept/i.test(still401.message) && still401.kind === 'refused', still401 && `${still401.kind}: ${still401.message}`)

    // ---- failures, in plain words
    fake.chatStatus = [404]
    const stopped = await failed(llm.chat(hi))
    check('deployment stopped or not found (404): says the AI model is not running', stopped instanceof llm.LlmError && /not running/i.test(stopped.message) && stopped.kind === 'not-running', stopped && `${stopped.kind}: ${stopped.message}`)
    fake.chatStatus = [429]
    const busy = await failed(llm.chat(hi))
    check('too many requests (429): says the AI model is busy', busy instanceof llm.LlmError && /busy/i.test(busy.message) && busy.kind === 'busy', busy && `${busy.kind}: ${busy.message}`)

    llm._resetTokens()
    fake.tokenStatus = 401
    const noToken = await failed(llm.chat(hi))
    fake.tokenStatus = 200
    check('token refused: an LlmError in plain words', noToken instanceof llm.LlmError && /sign in to SAP AI Core/i.test(noToken.message) && noToken.kind === 'refused', noToken && `${noToken.kind}: ${noToken.message}`)
    check('...and the secret is in no error message', ![still401, stopped, busy, noToken].some(e => e && e.message.includes(SECRET)))

    // ---- settings
    llm._resetTokens()
    delete process.env.AICORE_RESOURCE_GROUP
    delete process.env.LLM_MODEL
    await llm.chat(hi)
    check('without AICORE_RESOURCE_GROUP the group is "default"', last().rg === 'default', last().rg)
    check('without LLM_MODEL no model field is sent', !('model' in last().body))
    process.env.AICORE_CHAT_PATH = '/chat/completions?api-version=2024-02-01'
    await llm.chat(hi)
    check('AICORE_CHAT_PATH changes the path after the deployment id', last().url === '/v2/inference/deployments/d123/chat/completions?api-version=2024-02-01', last().url)
    delete process.env.AICORE_CHAT_PATH
    process.env.AICORE_API_URL = base + '/v2/'
    await llm.chat(hi)
    check('an AI_API_URL that already ends in /v2 is not doubled', last().url === '/v2/inference/deployments/d123/v1/chat/completions', last().url)

    process.env.AICORE_DEPLOYMENT_ID = ''
    check('without all AI Core settings it falls back to the external key', llm.provider() === 'openai', llm.provider())
    process.env.STRICT_MODE = 'true'
    check('...but not in STRICT_MODE: the external key is ignored, there is no model', llm.provider() === null && llm.mode() === 'mock', String(llm.provider()))
    process.env.AICORE_DEPLOYMENT_ID = 'd123'
    check('STRICT_MODE with complete AI Core settings: AI Core', llm.provider() === 'aicore' && llm.mode() === 'real', String(llm.provider()))

    check('no secret and no token was written to the log', !logged.includes(SECRET) && !/tok-\d/.test(logged.replace(/Bearer tok-\d+ rg-demo/g, '')), 'see the output above')
  } catch (e) {
    check('the test ran to the end', false, e && e.stack)
  }

  server.close()
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})
