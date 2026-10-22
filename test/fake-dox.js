'use strict'
/**
 * A tiny fake DOX server, to test the "real mode" code path (token, upload, polling) without credentials.
 *   node test/fake-dox.js
 *   DOX_URL=http://localhost:4010/dox DOX_TOKEN_URL=http://localhost:4010/oauth/token \
 *   DOX_CLIENT_ID=x DOX_CLIENT_SECRET=y npm start
 */
const http = require('http')
const fs = require('fs')
const path = require('path')

const sample = JSON.parse(fs.readFileSync(path.join(__dirname, '../test-data/sample-dox-job.json'), 'utf8'))
const jobs = {}
// the multipart body contains the options JSON; pull out what the client asked for
const parseOptions = body => { try { return JSON.parse((body.toString().match(/\{"schemaName":[^}]*\}/) || ['{}'])[0]) } catch { return {} } }
let seq = 0

http.createServer((req, res) => {
  const chunks = []
  req.on('data', c => chunks.push(c))
  req.on('end', () => {
    const body = Buffer.concat(chunks)
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
    const url = req.url.split('?')[0]
    console.log(req.method, req.url, req.headers.authorization ? '(bearer)' : '(no auth)')

    if (url === '/oauth/token' && req.method === 'POST') {
      const p = new URLSearchParams(body.toString())
      if (p.get('grant_type') !== 'client_credentials' || !p.get('client_id')) return send(400, { error: 'bad request' })
      return send(200, { access_token: 'fake-token', expires_in: 3600 })
    }
    if (req.headers.authorization !== 'Bearer fake-token') return send(401, { error: 'unauthorized' })

    if (url === '/dox/document/jobs' && req.method === 'POST') {
      const id = 'job-' + (++seq)
      jobs[id] = { polls: 0, hasFile: body.includes('filename='), hasOptions: body.includes('SAP_invoice_schema'), options: parseOptions(body) }
      return send(201, { id, status: 'PENDING' })
    }
    if (url === '/dox/document/jobs' && req.method === 'GET') {
      return send(200, { results: [{ status: 'DONE', id: 'a3a03e7a', fileName: 'Sample_Vendor_Invoice_TEST1.pdf', documentType: 'invoice' }] })
    }
    const m = url.match(/^\/dox\/document\/jobs\/([^/]+)$/)
    if (m && req.method === 'GET') {
      const j = jobs[m[1]]
      if (!j) return send(404, { error: 'not found' })
      if (++j.polls < 3) return send(200, { id: m[1], status: 'PENDING' })
      const o = j.options || {}
      // echo the requested schema like real DOX does, so the document records what was used
      return send(200, { ...sample, id: m[1], status: 'DONE', ...(o.schemaName ? { schemaName: o.schemaName } : {}), ...(o.documentType ? { documentType: o.documentType } : {}), _fake: { hasFile: j.hasFile, hasOptions: j.hasOptions, options: o } })
    }
    send(404, { error: 'unknown route ' + url })
  })
}).listen(4010, () => console.log('fake DOX on :4010'))