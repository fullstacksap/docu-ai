'use strict'
/**
 * Ask AI: the AI reads documents through read-only tools, as the logged-in user (srv/lib/ask.js).
 * Without an AI model the same tools answer a fixed set of questions (srv/lib/ask-rules.js).
 */
const { ask } = require('../lib/ask')

module.exports = (srv) => {
  srv.on('ask', req => ask(srv, req))
}
