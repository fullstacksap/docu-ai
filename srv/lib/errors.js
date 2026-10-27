'use strict'
/**
 * Errors with a message people can act on.
 *
 *   S4Error  - SAP Grow / RISE (s4-client.js reads SAP's own reason, e.g. "Posting period 010 2026 is not open")
 *   DoxError - SAP Document AI (dox.js turns HTTP codes into plain sentences)
 *
 * Both carry .detail: the technical text (status, code, raw answer) for admins. explain() splits any error into
 *   message - what the bell and the screen say
 *   detail  - what is kept on the document and in the log, for debugging
 */
class S4Error extends Error {
  constructor (message, { status, code, detail } = {}) {
    super(message)
    this.name = 'S4Error'
    this.status = status
    this.code = code
    this.detail = detail || ''
  }
}

class DoxError extends Error {
  constructor (message, { status, code, detail } = {}) {
    super(message)
    this.name = 'DoxError'
    this.status = status
    this.code = code
    this.detail = detail || ''
  }
}

/** Shorten at a word boundary and end with "…" (never "Ask th"). */
const clip = (text, max = 140) => {
  const t = String(text || '').replace(/\s+/g, ' ').trim()
  if (t.length <= max) return t
  const cut = t.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return (space > max * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,.;:(-]+$/, '') + '…'
}

// Looks like something only a developer can read: JSON, HTTP codes, Node error codes, stack-ish words.
const TECHNICAL = /[{}[\]]|\b[1-5]\d\d\b|\bE[A-Z]{3,}\b|ECONN|ETIMEDOUT|ENOTFOUND|undefined|null|TypeError|ReferenceError|SyntaxError|https?:\/\//

/**
 * @returns {{ message: string, detail: string }}
 */
function explain (e) {
  if (!e) return { message: 'Something went wrong.', detail: '' }
  const raw = String(e.message || e).trim()

  // ours: already written for people
  if (e.name === 'DoxError' || e.name === 'S4Error') return { message: raw, detail: e.detail || '' }

  // strict.refuse(): "<what> is not configured on this system (STRICT_MODE is on, ...)"
  const strict = raw.match(/^(.*?) is not configured on this system/)
  if (strict) return { message: `${strict[1]} is not set up on this system yet. Ask your admin to connect it.`, detail: raw }

  // a plain sentence from our own code ("No file content found. Upload a PDF first.") can be shown as it is
  if (!TECHNICAL.test(raw) && raw.length <= 200) return { message: raw, detail: '' }

  return { message: 'Something went wrong. Open the document for the technical details.', detail: raw }
}

/** What is stored in Documents.errorText: the plain message, then the technical part in brackets. */
const errorText = why => (why.message + (why.detail ? ` [${why.detail}]` : '')).slice(0, 500)

module.exports = { S4Error, DoxError, explain, clip, errorText }
