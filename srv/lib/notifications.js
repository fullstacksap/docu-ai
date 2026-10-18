'use strict'
/** Housekeeping for the Notification table. */
const cds = require('@sap/cds')

const retentionDays = () => Number(process.env.NOTIFICATION_RETENTION_DAYS) || 30

/** Delete notifications older than the retention period. Returns how many were removed. */
async function purge (db, now = Date.now()) {
  const { Notification } = cds.entities('docx')
  const cutoff = new Date(now - retentionDays() * 86400000).toISOString()
  return db.run(DELETE.from(Notification).where('createdAt <', cutoff))
}

module.exports = { purge, retentionDays }
