'use strict'
/**
 * Connection and posting settings for the SAP system an invoice is sent to (Grow or RISE).
 *
 * One deployment normally talks to ONE system, so only that one is configured. Each target has its own prefix:
 *   S4_GROW_...   or   S4_RISE_...
 *
 *   DESTINATION    name of a BTP destination (subaccount > Connectivity > Destinations). Replaces URL and the login below, and is
 *                  the way to reach a system behind the Cloud Connector (destination proxy type OnPremise). See srv/lib/destination.js.
 *   URL            base URL, e.g. https://my123456-api.s4hana.cloud.sap   (no path)
 *   USER, PASSWORD            communication user (basic authentication), OR
 *   TOKEN_URL, CLIENT_ID, CLIENT_SECRET   OAuth 2.0 client credentials
 *   SAP_CLIENT     optional, adds sap-client=<n> (RISE / private edition)
 *   COMPANY_CODE   company code the invoice is booked in (required)
 *   TAX_CODE       tax code for the invoice lines, e.g. V1 (required)
 *   GL_ACCOUNT     expense account for invoices WITHOUT a purchase order (required for those)
 *   SUBMIT_MODE    park (default) | post.  park = SAP keeps a draft for the AP clerk, post = booked at once.
 *                  S4_SUBMIT_MODE sets it for all targets.
 *
 * Customer purchase orders (-> sales order, API_SALES_ORDER_SRV, scenario SAP_COM_0109):
 *   SALES_ORG, DISTRIBUTION_CHANNEL, DIVISION   optional. Needed only when a customer is set up for more than one
 *                  sales area; with one, that one is used.
 *   SALES_ORDER_TYPE   default OR (standard order)
 *
 * Customer payment advices (-> incoming payment + clearing, Journal Entry SOAP APIs, scenario SAP_COM_0002):
 *   BANK_GL_ACCOUNT    the G/L account the money arrives on (bank / incoming-payment clearing account). Required.
 *   PAYMENT_DOC_TYPE   default DZ (customer payment)
 *   JE_POST_PATH       default /sap/bc/srt/scs_ext/sap/journalentrycreaterequestconfi   (Journal Entry - Post, synchronous)
 *   JE_CLEAR_PATH      default /sap/bc/srt/scs_ext/sap/journalentrybulkclearingreques   (Journal Entry - Clearing, asynchronous)
 *                  Compare both with the service URLs shown in the SAP_COM_0002 communication arrangement.
 *   API_USER           user name written into the journal entry (CreatedByUser); default: USER above
 *   COMPANY_CODE is needed here too.
 *
 * Nothing configured = mock mode: demo validation data and a fake submit (what the tests and local runs use).
 * S4_MODE=mock forces mock mode.
 */
const TARGETS = ['Grow', 'RISE']

const settings = (target, env = process.env) => {
  const p = `S4_${String(target).toUpperCase()}_`
  const get = name => (env[p + name] || '').trim() || undefined
  const mode = (get('SUBMIT_MODE') || env.S4_SUBMIT_MODE || 'park').toLowerCase()
  return {
    target,
    destination: get('DESTINATION'),   // name of a BTP destination; then URL and login come from it (srv/lib/destination.js)
    url: (get('URL') || '').replace(/\/+$/, '') || undefined,
    user: get('USER'),
    password: get('PASSWORD'),
    tokenUrl: get('TOKEN_URL'),
    clientId: get('CLIENT_ID'),
    clientSecret: get('CLIENT_SECRET'),
    sapClient: get('SAP_CLIENT'),
    companyCode: get('COMPANY_CODE'),
    taxCode: get('TAX_CODE'),
    glAccount: get('GL_ACCOUNT'),
    mode: mode === 'post' ? 'post' : 'park',
    salesOrg: get('SALES_ORG'),
    distributionChannel: get('DISTRIBUTION_CHANNEL'),
    division: get('DIVISION'),
    salesOrderType: get('SALES_ORDER_TYPE') || 'OR',
    bankGlAccount: get('BANK_GL_ACCOUNT'),
    paymentDocType: get('PAYMENT_DOC_TYPE') || 'DZ',
    jePostPath: get('JE_POST_PATH') || '/sap/bc/srt/scs_ext/sap/journalentrycreaterequestconfi',
    jeClearPath: get('JE_CLEAR_PATH') || '/sap/bc/srt/scs_ext/sap/journalentrybulkclearingreques',
    apiUser: get('API_USER') || get('USER'),
    timeoutMs: Number(env.S4_TIMEOUT_MS) || 30000
  }
}

const hasCredentials = c => !!c.destination || !!c.url && ((!!c.user && !!c.password) || (!!c.tokenUrl && !!c.clientId && !!c.clientSecret))
const configuredTargets = (env = process.env) => TARGETS.filter(t => hasCredentials(settings(t, env)))

/** 'real' when a system is configured, else 'mock'. */
const mode = (env = process.env) => (env.S4_MODE === 'mock' ? 'mock' : configuredTargets(env).length ? 'real' : 'mock')

/** In real mode with exactly one system configured, that system is the target whatever the screen sent. */
const forcedTarget = (env = process.env) => {
  if (mode(env) !== 'real') return null
  const t = configuredTargets(env)
  return t.length === 1 ? t[0] : null
}

/** What is missing before an invoice can be created. Plain sentences, shown to the user. */
/** kind: 'invoice' (default) | 'salesOrder' | 'payment' */
const setupProblems = (cfg, { hasPurchaseOrder, kind = 'invoice' } = {}) => {
  const p = `S4_${cfg.target.toUpperCase()}_`
  const out = []
  if (!hasCredentials(cfg)) out.push(`${cfg.target} is not connected in this deployment (${p}DESTINATION, or ${p}URL and a login, is not set).`)
  if (kind === 'salesOrder') return out   // sales area and pricing come from the customer master in SAP
  if (!cfg.companyCode) out.push(`The company code is not set up (${p}COMPANY_CODE).`)
  if (kind === 'payment') {
    if (!cfg.bankGlAccount) out.push(`The bank G/L account for incoming payments is not set up (${p}BANK_GL_ACCOUNT).`)
    return out
  }
  if (!cfg.taxCode) out.push(`The tax code is not set up (${p}TAX_CODE).`)
  if (!hasPurchaseOrder && !cfg.glAccount) out.push(`This invoice has no purchase order, and no G/L account is set up for such invoices (${p}GL_ACCOUNT).`)
  return out
}

module.exports = { TARGETS, settings, hasCredentials, configuredTargets, mode, forcedTarget, setupProblems }
