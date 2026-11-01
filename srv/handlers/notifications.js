'use strict'
/**
 * The bell: mark one or all notifications as read, and remove old ones. They are written by status.js only.
 */
const cds = require('@sap/cds')
const { purge: purgeNotifications } = require('../lib/notifications')
const { idOf } = require('./shared')

module.exports = (srv, ctx) => {
  const { db, log } = ctx
  const { Notifications } = srv.entities
  const { Notification: Notif } = cds.entities('docx')

  // Old notifications are removed (default 30 days, NOTIFICATION_RETENTION_DAYS). At start and every 6 hours.
  const purge = () => purgeNotifications(db).catch(e => log.warn('notification cleanup failed: ' + e.message))
  purge()
  setInterval(purge, 6 * 3600 * 1000).unref()

  // The recipient is checked here too (not only in @restrict): defence in depth.
  srv.on('markRead', Notifications, async req => {
    const ID = idOf(req)
    const n = await db.run(UPDATE(Notif).set({ isRead: true }).where({ ID, recipient: req.user.id }))
    if (!n) return req.error(404, 'Notification not found')
  })
  srv.on('markAllRead', async req => {
    return db.run(UPDATE(Notif).set({ isRead: true }).where({ recipient: req.user.id, isRead: false }))
  })
}
