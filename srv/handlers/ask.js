'use strict'
/**
 * Ask AI: the AI reads documents through read-only tools, as the logged-in user (srv/lib/ask.js).
 */
const { ask } = require('../lib/ask')

module.exports = (srv) => {
  srv.on('ask', req => ask(srv, req))
}
