# AI in Docu AI: Ask AI, the checking agent and strict mode

The design and its decisions (What / Alternatives / Why) are in [agent-plan.md](agent-plan.md). This page is the operator's view: which settings switch what on, and where document data may go.

## Strict mode and the AI settings

- `STRICT_MODE=true`: sample or fake data is never shown. No DOX settings = extraction refuses; no SAP settings = submit refuses.
  Without an AI model Ask AI still works: it answers a fixed set of questions (counts, lists, totals per currency or
  supplier) from the real documents, and nothing leaves the system (`srv/lib/ask-rules.js`). With a model, those
  questions are still answered by the rules, also in a chat; the model gets only what the rules decline, with the chat
  history. Without a model, a question the rules decline in a chat gets a line asking for the full question. If the
  model cannot be reached, Ask AI says so and keeps answering by rules. Each answer says which one wrote it ("Exact
  answer from your documents · no AI", or "AI can make mistakes"), and while no model is configured the suggested
  questions on the Ask AI page and on Home are only ones the rules answer (`config().askModel`,
  `app/ui5/webapp/model/askSuggest.js`). The document type is then
  decided by rules alone; an unsure document waits in "Needs type" for a person.
  **In strict mode the only AI model used is our own on SAP AI Core** (`AICORE_AUTH_URL`, `AICORE_CLIENT_ID`,
  `AICORE_CLIENT_SECRET`, `AICORE_API_URL`, `AICORE_DEPLOYMENT_ID`, optional `AICORE_RESOURCE_GROUP` and `LLM_MODEL`).
  An external `LLM_API_KEY` is ignored there, and the start-up log says so; it is for local development only.
  The AI Core request shape is an assumption until a model is deployed (`docs/agent-plan.md`, section 7):
  check it with `npm run check:llm`.
- Add the `S4_GROW_*` / `S4_RISE_*` settings only after `npm run check:s4` passes against that system. Start with `park`.
- With a SAP system connected, invoices are also checked against their purchase order (`srv/lib/match-rules.js`): unit
  price per unit (SAP's price per price unit, rounded to the currency) and quantity per line, a duplicate in SAP, and the
  same invoice in another Docu AI document. A price or quantity difference is an error when invoices are posted
  (`S4_<TARGET>_SUBMIT_MODE=post`) and a warning when they are parked. Settings, all optional:
  `MATCH_PRICE_TOLERANCE_PCT`, `MATCH_PRICE_TOLERANCE_ABS`, `MATCH_QTY_TOLERANCE_PCT` (default 0: exact), and
  `MATCH_PO_REQUIRED=true` to refuse invoices without a purchase order number (default: a warning).
- The AI check of a document (`docs/agent-plan.md`) only ever uses our own model on SAP AI Core. `AGENT_ENABLED=false`
  switches it off for a system; the SAP check still runs. After the model could not be reached, Ask AI and the AI check
  leave it alone for `LLM_PAUSE_MS` (default 5 minutes). `getDocumentStatus` and `checkDocument` on a document give its
  status in one fixed shape, for the screens and, later, for an assistant.
  The AI check runs in the background after a SAP check finds a problem (`AGENT_AUTO=false`: only on `checkDocument`).
  The review screen shows it in the "AI check" panel (one "Off" line without a model): what was found, a suggestion
  with the value before and after, and the SAP lookups it made. **Apply suggestion** changes the document the way a
  person's own correction would and checks it again; it never submits. After Apply the panel says what Submit will do,
  read from the submit mode (post or park). Apply and Dismiss are in the History with the person's name.
  `npm run test:agentpanel` checks the panel in a headless browser (Chromium, UI5 from ui5.sap.com).
  It explains the problem and may propose a change that it has checked against SAP; it never changes the document and
  never posts. A check lost in a restart is run again (up to 3 attempts). Limits: `AGENT_RUN_MS` (90 s),
  `AGENT_MAX_ROUNDS` (6), `AGENT_MAX_TOOL_CALLS` (12), `AGENT_LOST_MS` (10 min), `AGENT_MAX_ATTEMPTS` (3),
  `AGENT_LIMIT_PER_DAY` (500 per app instance).


