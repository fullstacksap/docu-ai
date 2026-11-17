'use strict'
/**
 * What the screens read once: the settings decided on the server (config), who is logged in (me), and which files
 * the upload accepts (uploadTypes).
 */
const dox = require('../lib/dox')
const llm = require('../lib/llm-client')
const { CONFIDENCE_THRESHOLD } = require('../lib/config')
const { linkTemplates: sapLinks } = require('../lib/s4-status')
const { pickTarget, whoIs, MAX_UPLOAD_MB } = require('./shared')

module.exports = (srv) => {
  // askModel: the same test ask.js uses for "is there a tier 2". A model that is configured but paused still counts:
  // the pause is minutes, and Ask AI says so in the answer.
  srv.on('config', () => ({ confidenceThreshold: CONFIDENCE_THRESHOLD, target: pickTarget(), sapLinks: sapLinks(pickTarget()), askModel: llm.mode() !== 'mock' }))

  // Who is looking: the Home greeting uses the first name. From the login (XSUAA / IAS given name), else from the
  // user id ("siti.aminah@company.com" -> "Siti"). Empty when it cannot be told.
  srv.on('me', req => whoIs(req.user))

  srv.on('uploadTypes', async () => {
    const { types, source } = await dox.fileTypes()
    return { mimeTypes: types, maxMb: MAX_UPLOAD_MB, source }
  })
}
