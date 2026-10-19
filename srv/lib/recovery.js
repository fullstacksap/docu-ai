'use strict'
/**
 * Picks up extraction work that was lost.
 *
 * Extraction runs in the background after the upload (cds.spawn). If the app restarts or crashes meanwhile, the
 * document stays "Extracting" (or "Uploaded") forever. This finds those documents and runs them again, a limited
 * number of times. Several app instances can run it at the same time: each document is claimed with one
 * conditional UPDATE, so only one instance gets it.
 *
 * Settings: EXTRACT_STALE_MS (default 10 min: how long a document may sit untouched before it counts as lost),
 *           EXTRACT_MAX_ATTEMPTS (default 3).
 */
const staleMs = () => Number(process.env.EXTRACT_STALE_MS) || 10 * 60 * 1000
const maxAttempts = () => Number(process.env.EXTRACT_MAX_ATTEMPTS) || 3

/**
 * @param {object} o
 * @param {object} o.db        database service
 * @param {object} o.Docs      the Documents entity
 * @param {Function} o.run     async (ID) => runs the extraction
 * @param {Function} o.fail    async (ID, text) => marks the document Failed
 * @param {object} [o.log]
 * @returns {Promise<{restarted: string[], gaveUp: string[]}>}
 */
async function recoverStuck ({ db, Docs, run, fail, log = console }) {
  const cutoff = new Date(Date.now() - staleMs()).toISOString()
  // "Uploaded" only counts when a file is there: a document created and never filled is not lost work.
  const stuck = await db.run(
    SELECT.from(Docs).columns('ID', 'status', 'extractAttempts')
      .where`(status = 'Extracting' or status = 'Uploaded') and modifiedAt < ${cutoff} and content is not null`
  )
  const restarted = []
  const gaveUp = []
  for (const d of stuck) {
    if ((d.extractAttempts || 0) >= maxAttempts()) {
      const claimed = await db.run(UPDATE(Docs).where({ ID: d.ID, status: d.status, modifiedAt: { '<': cutoff } }).with({ status: 'Failed' }))
      if (claimed) {
        await fail(d.ID, `Extraction did not finish after ${maxAttempts()} attempts (the server restarted or DOX did not answer). Press Extract to try again.`)
        gaveUp.push(d.ID)
      }
      continue
    }
    // the claim: only the instance whose UPDATE changes a row may run it
    const claimed = await db.run(
      UPDATE(Docs).where({ ID: d.ID, status: d.status, modifiedAt: { '<': cutoff } })
        .with({ status: 'Extracting', extractAttempts: { '+=': 1 } })
    )
    if (!claimed) continue
    log.info?.(`document ${d.ID}: extraction was lost (${d.status}), running it again (attempt ${(d.extractAttempts || 0) + 1})`)
    restarted.push(d.ID)
    await run(d.ID)
  }
  return { restarted, gaveUp }
}

module.exports = { recoverStuck, staleMs, maxAttempts }
