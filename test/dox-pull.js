'use strict'
// Pulls every DOX job and its extraction result into ./dox-export/*.json
// Env (same names as the app's .env): DOX_URL, DOX_TOKEN_URL, DOX_CLIENT_ID, DOX_CLIENT_SECRET
// Optional: DOX_CLIENT (the clientId used at upload, e.g. c_00)
const fs = require('fs')
const { DOX_URL, DOX_TOKEN_URL, DOX_CLIENT_ID, DOX_CLIENT_SECRET, DOX_CLIENT } = process.env
for (const k of ['DOX_URL', 'DOX_TOKEN_URL', 'DOX_CLIENT_ID', 'DOX_CLIENT_SECRET']) {
  if (!process.env[k]) { console.error(`Missing environment variable: ${k}`); process.exit(1) }
}
const base = DOX_URL.replace(/\/$/, '')

async function token () {
  const res = await fetch(DOX_TOKEN_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: 'Basic ' + Buffer.from(`${DOX_CLIENT_ID}:${DOX_CLIENT_SECRET}`).toString('base64')
    },
    body: 'grant_type=client_credentials'
  })
  if (!res.ok) throw new Error('Token failed: ' + res.status)
  return (await res.json()).access_token
}

;(async () => {
  const auth = { Authorization: 'Bearer ' + await token() }
  fs.mkdirSync('dox-export', { recursive: true })
  const seen = new Set()
  let offset = 0
  for (;;) {
    const q = new URLSearchParams({ limit: '100', offset: String(offset) })
    if (DOX_CLIENT) q.set('clientId', DOX_CLIENT)
    const res = await fetch(`${base}/document/jobs?${q}`, { headers: auth })
    if (!res.ok) throw new Error('List failed: ' + res.status + ' ' + await res.text())
    const page = (await res.json()).results || []
    const fresh = page.filter(j => !seen.has(j.id))
    if (!fresh.length) break // nothing new: the API repeated itself or we are done
    for (const job of fresh) {
      seen.add(job.id)
      const r = await fetch(`${base}/document/jobs/${job.id}?returnNullValues=true`, { headers: auth })
      if (!r.ok) { console.log('skip', job.id, r.status); continue }
      fs.writeFileSync(`dox-export/${job.id}.json`, JSON.stringify(await r.json(), null, 2))
      console.log(job.id, job.fileName || '', job.status || '', job.created || '')
    }
    if (page.length < 100) break
    offset += page.length
  }
  console.log(`Done: ${seen.size} job(s) saved in dox-export/`)
})().catch(e => { console.error(e.message); process.exit(1) })