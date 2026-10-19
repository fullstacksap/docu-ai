'use strict'
/**
 * The briefing agent. After a document is extracted it studies the client and the document and saves:
 *   - one ClientProfile per user and client (cached, rebuilt only when stale or on demand)
 *   - Insight rows for this document (flags with evidence)
 *
 * It only advises. The LLM can call the read-only tools in tools.js and nothing else. This runner writes
 * ClientProfiles and Insights, plus the briefing status columns on the document. It never touches the extracted
 * fields, never routes and never submits. It never throws: a failure is stored as insightStatus = Failed and
 * review and submit carry on as before.
 *
 *   INSIGHTS_PROFILE_TTL_DAYS   how long a profile counts as fresh, default 7
 *   INSIGHTS_MAX_STEPS          LLM turns per briefing, default 4
 */
const cds = require('@sap/cds')
const { TOOLS, clientKeyOf, HISTORY_STATUSES, mode, round2, num } = require('./tools')
const { createLlm } = require('./llm')
const quota = require('./quota')

const DAY = 24 * 3600 * 1000
const running = new Set()   // document IDs with a briefing in progress (this instance)
const isUrl = s => /^https?:\/\/\S+$/i.test(String(s || ''))

/** Profile numbers from the client's documents (earlier ones plus this one). Plain statistics, no model. */
function buildStats (history, cur) {
  const docs = [...history, cur]
  const currency = mode(docs.map(d => d.currency))
  const amounts = docs.filter(d => d.grossAmount != null && d.currency === currency).map(d => d.grossAmount)
  const items = new Map()
  for (const d of docs) for (const it of d.items) if (it.description) items.set(it.description, (items.get(it.description) || 0) + 1)
  const dates = docs.map(d => d.documentDate).filter(Boolean).sort()
  return {
    docCount: docs.length,
    currency,
    avgAmount: amounts.length ? round2(amounts.reduce((s, v) => s + v, 0) / amounts.length) : null,
    paymentTerms: mode(docs.map(d => d.paymentTerms)),
    commonItems: [...items].sort((a, b) => b[1] - a[1]).slice(0, 5).map(e => e[0]).join(', ').slice(0, 500),
    lastDocumentDate: dates.length ? dates[dates.length - 1] : null
  }
}

/**
 * Run the briefing for one document.
 * @param {object} o
 * @param {string} o.documentId
 * @param {boolean} [o.force]   rebuild the client profile even if it is fresh (the refreshClientProfile action)
 * @param {object} [o.srv]      the service, used to emit InsightsReady
 * @returns {Promise<{status:string, error?:string, warnings?:number, infos?:number}>}
 */
async function runBriefing ({ documentId, force = false, srv, llm }) {
  const log = cds.log('insights')
  const db = await cds.connect.to('db')
  const { Documents: Docs, ClientProfiles: Profiles, Insights } = cds.entities('docx')
  const setDoc = patch => db.run(UPDATE(Docs, documentId).with(patch))

  if (running.has(documentId)) return { status: 'Running' }
  running.add(documentId)
  try {
    const doc = await db.run(SELECT.one.from(Docs).columns('ID', 'status', 'createdBy').where({ ID: documentId }))
    if (!doc || !HISTORY_STATUSES.includes(doc.status)) return { status: 'Skipped' }
    const owner = doc.createdBy
    const ctx = { db, owner }

    await setDoc({ insightStatus: 'Running', insightError: null })

    const cur = await TOOLS.getDocument(ctx, { id: documentId })
    if (!cur.found) throw new Error('Document not found')

    // no client name on the document: nothing to compare with
    if (!cur.clientKey) {
      await db.run(DELETE.from(Insights).where({ document_ID: documentId }))
      await setDoc({ clientKey: null, insightStatus: 'Done', insightError: null, insightAt: new Date().toISOString() })
      return { status: 'Done', warnings: 0, infos: 0 }
    }

    const ttl = (Number(process.env.INSIGHTS_PROFILE_TTL_DAYS) || 7) * DAY
    let profile = await db.run(SELECT.one.from(Profiles).where({ owner, clientKey: cur.clientKey }))
    const fresh = !!profile && !force && Date.now() - new Date(profile.refreshedAt).getTime() < ttl

    // ---- the loop: the LLM asks for tools, we run them (read-only), until it gives a final answer ----
    llm = llm || createLlm()
    const history = []
    const maxSteps = Number(process.env.INSIGHTS_MAX_STEPS) || 4
    let final = null
    for (let step = 0; step < maxSteps && !final; step++) {
      quota.take(owner)
      const r = await llm.step({
        document: { id: documentId, client: cur.clientKey },
        profile: fresh ? profile : null,
        history
      })
      if (r.final) { final = r.final; break }
      for (const call of r.toolCalls || []) {
        const tool = Object.hasOwn(TOOLS, call.name) ? TOOLS[call.name] : null
        let result
        if (!tool) result = { error: `Unknown tool "${call.name}"` }
        else {
          try { result = await tool(ctx, call.args || {}) } catch (e) { result = { error: String(e.message).slice(0, 200) } }
        }
        history.push({ tool: call.name, args: call.args, result })
      }
    }
    if (!final) throw new Error('The briefing did not finish')

    // ---- evidence: a flag without a real past document or a URL a tool returned is dropped ----
    const known = new Set()
    for (const h of history) {
      for (const d of h.result?.documents || []) known.add(d.id)
      for (const u of h.result?.urls || []) known.add(u)
    }
    const flags = (final.flags || []).filter(f =>
      f && f.message && ['info', 'warning'].includes(f.severity) && known.has(f.evidence) && (isUrl(f.evidence) || !f.evidence.includes(' '))
    )
    const dropped = (final.flags || []).length - flags.length
    if (dropped) log.warn(`document ${documentId}: dropped ${dropped} flag(s) without valid evidence`)

    // ---- the profile ----
    // The numbers are plain statistics over the owner's own documents, so they are refreshed every time (cheap, no model).
    // The narrative summary is the part a model writes (and later the web research): it is rebuilt only when the
    // profile is stale or refreshed on demand, never once per document.
    const past = (await TOOLS.getClientHistory(ctx, { client: cur.clientKey, excludeId: documentId })).documents
    const stats = buildStats(past, cur)
    if (!profile) {
      await db.run(INSERT.into(Profiles).entries({
        owner, clientKey: cur.clientKey, name: String(cur.client).slice(0, 255), ...stats,
        summary: (final.profileSummary || '').slice(0, 1000), refreshedAt: new Date().toISOString(), source: llm.name
      }))
    } else if (!fresh) {
      await db.run(UPDATE(Profiles, profile.ID).with({
        name: String(cur.client).slice(0, 255), ...stats,
        summary: (final.profileSummary || profile.summary || '').slice(0, 1000), refreshedAt: new Date().toISOString(), source: llm.name
      }))
    } else {
      await db.run(UPDATE(Profiles, profile.ID).with(stats))
    }
    profile = await db.run(SELECT.one.from(Profiles).where({ owner, clientKey: cur.clientKey }))

    // ---- save: replace this document's insights ----
    await db.run(DELETE.from(Insights).where({ document_ID: documentId }))
    const now = new Date().toISOString()
    if (flags.length) {
      await db.run(INSERT.into(Insights).entries(flags.map(f => ({
        document_ID: documentId,
        client_ID: profile.ID,
        owner,
        severity: f.severity,
        code: f.code || null,
        message: String(f.message).slice(0, 300),
        evidence: String(f.evidence).slice(0, 500),
        createdAt: now
      }))))
    }
    await setDoc({ clientKey: cur.clientKey, insightStatus: 'Done', insightError: null, insightAt: now })

    const warnings = flags.filter(f => f.severity === 'warning').length
    const infos = flags.length - warnings
    log.info(`document ${documentId}: briefing done (${warnings} warnings, ${infos} infos, profile ${fresh ? 'reused' : 'rebuilt'})`)
    try { await srv?.emit('InsightsReady', { document: documentId, client: cur.client, warnings, infos }) } catch (e) { log.warn('InsightsReady not emitted', e.message) }
    return { status: 'Done', warnings, infos }
  } catch (e) {
    log.error(`document ${documentId}: briefing failed`, e)
    const msg = String(e.message || e).slice(0, 300)
    try { await setDoc({ insightStatus: 'Failed', insightError: msg, insightAt: new Date().toISOString() }) } catch { /* the document may be gone */ }
    return { status: 'Failed', error: msg }
  } finally {
    running.delete(documentId)
  }
}

module.exports = { runBriefing, buildStats, clientKeyOf, num }
