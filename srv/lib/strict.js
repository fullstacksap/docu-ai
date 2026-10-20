'use strict'
/**
 * STRICT_MODE=true (set it in the doc-extractor-config service of a real company system).
 * Strict mode never pretends: when DOX, SAP (Grow/RISE) or the AI key is not configured, the feature refuses with a clear
 * message instead of returning sample data or a fake "MOCK-..." reference. Off by default, so local runs and tests keep mock mode.
 */
const on = (env = process.env) => String(env.STRICT_MODE || '').toLowerCase() === 'true'
const refuse = what => new Error(`${what} is not configured on this system (STRICT_MODE is on, so sample data is not used). Ask the administrator.`)
module.exports = { on, refuse }
