'use strict'
// SAP AI Core client against a fake AI Core: token request, resource group header, deployment URL, tool calls.
const http = require('http')
let failures = 0
const check = (name, ok, extra = '') => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  -> ' + extra : ''}`); if (!ok) failures++ }

const seen = { tokenCalls: 0, chat: [] }
const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    if (req.url === '/oauth/token') {
      seen.tokenCalls++
      seen.tokenBody = body
      res.setHeader('Content-Type', 'application/json')
      return res.end(JSON.stringify({ access_token: 'tok-123', expires_in: 3600 }))
    }
    seen.chat.push({ url: req.url, auth: req.headers.authorization, rg: req.headers['ai-resource-group'], body: JSON.parse(body) })
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'searchDocuments', arguments: '{"limit":3}' } }] } }] }))
  })
})

server.listen(0, async () => {
  const base = `http://127.0.0.1:${server.address().port}`
  Object.assign(process.env, {
    AICORE_API_URL: base + '/', AICORE_AUTH_URL: base, AICORE_CLIENT_ID: 'cid', AICORE_CLIENT_SECRET: 'sec',
    AICORE_DEPLOYMENT_ID: 'd123', AICORE_RESOURCE_GROUP: 'rg-demo', LLM_API_KEY: 'should-not-be-used'
  })
  const llm = require('../srv/lib/llm-client')
  check('AI Core is chosen, and the mode is real', llm.provider() === 'aicore' && llm.mode() === 'real')

  const r1 = await llm.chat({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'searchDocuments', parameters: {} } }] })
  const c = seen.chat[0]
  check('token requested with client credentials', /grant_type=client_credentials/.test(seen.tokenBody) && /client_id=cid/.test(seen.tokenBody))
  check('calls the deployment URL', c.url === '/v2/inference/deployments/d123/chat/completions?api-version=2024-02-01', c.url)
  check('sends the bearer token and the resource group', c.auth === 'Bearer tok-123' && c.rg === 'rg-demo')
  check('sends no model field', !('model' in c.body))
  check('tool call comes back in the app shape', r1.toolCalls[0].name === 'searchDocuments' && r1.toolCalls[0].arguments.limit === 3)

  await llm.chat({ messages: [{ role: 'user', content: 'again' }], tools: [] })
  check('the token is reused', seen.tokenCalls === 1, `token calls: ${seen.tokenCalls}`)

  process.env.AICORE_DEPLOYMENT_ID = ''
  check('without all AI Core settings it falls back to the normal key', llm.provider() === 'openai')

  server.close()
  console.log(failures ? `\n${failures} FAILED` : '\nAll checks passed')
  process.exit(failures ? 1 : 0)
})
