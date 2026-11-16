'use strict'
/**
 * STRICT_MODE=true (set it in the doc-extractor-config service of a real company system).
 * Strict mode means one thing: never show sample or fake data. When DOX or SAP (Grow/RISE) is not configured, the feature
 * refuses with a clear message instead of returning the sample invoice or a fake "MOCK-..." reference.
 * It does not mean "off unless configured": a feature that answers from real data without the missing piece stays on.
 * Ask AI without an AI key is that case: it answers from the documents by rules (ask-rules.js). See docs/refactor-plan.md, decision 7.
 * Off by default, so local runs and tests keep mock mode.
 */
const on = (env = process.env) => String(env.STRICT_MODE || '').toLowerCase() === 'true'
const refuse = what => new Error(`${what} is not configured on this system (STRICT_MODE is on, so sample data is not used). Ask the administrator.`)
module.exports = { on, refuse }
