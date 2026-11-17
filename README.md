# doc-extractor

Upload a PDF, extract the fields with SAP Document Information Extraction (DOX), review them next to the PDF, submit to SAP.

## Run it

```bash
npm install
npm start            # mock mode, no credentials needed
npm test             # in a second terminal, runs the backend smoke test (23 checks)
```

Open http://localhost:4004/ui5/webapp/index.html (needs internet, UI5 loads from ui5.sap.com).
The OData service (`ReviewService`) is at http://localhost:4004/odata/v4/review/.
The old Fiori Elements admin app (`app/documents`) and `DocumentService` were removed.

## How the flow works

1. **Upload**: create a document, attach the PDF, Save. Saving a new document starts the extraction in the background.
2. **Extract** (`srv/lib/dox.js`): file is hashed (duplicates are marked `Duplicate`), sent to DOX, the job is polled until `DONE`, and the header fields and line items are stored with confidence and coordinates.
3. **Review**: open the document, press Edit, correct values. The original DOX value stays in "Extracted by DOX". Saving an edited document sets the status to `Reviewed`.
4. **Submit** (`srv/lib/s4.js`): checks the required fields, then posts. Currently a mock that returns a `MOCK-...` reference. Submitting twice returns the same reference.

Statuses: Uploaded, Extracting, Extracted, Reviewed, Submitted, Duplicate, Failed.

## Mock vs real DOX

With no `DOX_*` values the app uses `test-data/sample-dox-job.json` (a real DOX response for the SAP sample invoice), so every upload returns the same fields.

For real extraction: copy `.env.example` to `.env`, fill in the URL, token URL, client ID and secret, restart. Check the log line `extracted N fields (real mode)`.
A `.env` file is not deployed. In Cloud Foundry the same settings come from a user-provided service (see below).
The upload call in `dox.js` (multipart `file` + `options`) follows the DOX API as I know it. Compare it with your Swagger page (POST /document/jobs) if the first real call fails.

## WebViewer (optional)

Without it the preview section falls back to the browser's PDF viewer (no highlights).
To get field highlights: download the Apryse WebViewer package, copy its `lib` folder to `app/documents/webapp/webviewer/lib` (so `webviewer.min.js` sits directly inside), and set the license key in `webapp/index.html`. That folder is git-ignored.

## Deploy to Cloud Foundry

One-time setup in the target space:

```bash
cf create-service postgresql-db <plan> db        # skip if the instance "db" already exists
cf cups doc-extractor-config -p '{"DOX_URL":"...","DOX_TOKEN_URL":"...","DOX_CLIENT_ID":"...","DOX_CLIENT_SECRET":"...","LLM_API_KEY":"..."}'
```

Then `mbt build` and `cf deploy mta_archives/*.mtar -e prod.mtaext`. (The GitHub workflow does not use `prod.mtaext`: it deploys
`main` to the company dev space with `company.mtaext`, see "Deploying from GitHub" below.) Check the srv log for
`settings from service doc-extractor-config` and that there is no "MOCK mode" warning.
To change a value: `cf uups doc-extractor-config -p '{...}'`, then `cf restart doc-extractor-srv`.

Users: everyone who logs in sees their own documents. For the `admin` role (sees all documents), create a role collection
in the BTP cockpit that contains the role `admin` of this app and assign it to the user.

A lost extraction (restart while it ran) is found again within a minute and re-run, at most `EXTRACT_MAX_ATTEMPTS` (3) times.

### Where the web apps come from (HTML5 application repository)

Both apps are built with UI5 Tooling (`npm run build` in `app/ui5` and `app/documents`, run by `mbt build`) and deployed
to the HTML5 application repository: `doc-extractor-html5-repo-host` (plan app-host) stores them, and
`doc-extractor-html5-runtime` (plan app-runtime) lets our approuter serve them. Work Zone lists them from the app-host
instance (business solution `doc-extractor`).

| Address on the approuter | App | Served by |
|---|---|---|
| `/` → `/doccapui5/index.html` | Document AI (`app/ui5`) | HTML5 repository |
| `/doccapdocuments/index.html` | Documents (`app/documents`) | HTML5 repository |
| `/ui5/webapp/index.html`, `/documents/webapp/index.html` | the same two apps | CAP service (fallback, to be removed later) |

Each app asks for its data next to its own files (`<app>/odata/v4/review/...`); its `xs-app.json` sends that to the
destination `srv-api`. Launchpad intents: `DocumentExtraction-review` (Document AI), `DocumentExtraction-manage` (Documents).

Check both apps through the real approuter, locally, before deploying (headless Chromium, SAP's HTML5 repository mock,
no login, mock DOX/SAP/LLM; UI5 still loads from ui5.sap.com):

```bash
npm ci && (cd .deploy/app-router && npm ci)
npx playwright-core install chromium    # once
npm run test:approuter
```

## Connecting SAP Grow or RISE

Without settings the app runs in demo mode (fake vendors/POs, fake `MOCK-...` submit). To go real, add the `S4_GROW_*`
or `S4_RISE_*` settings from `.env.example` (locally in `.env`, in Cloud Foundry into the `doc-extractor-config` service).
They are read by `srv/lib/s4-config.js`, which also explains each one.

What changes once a system is connected:
- **Validation** asks SAP: vendor exists and is not blocked, purchase order exists and is open, belongs to that vendor, same
  currency and company code, lines can be matched; and the posting setup (company code, tax code, G/L account) is complete.
- **Submit** creates the supplier invoice through `API_SUPPLIERINVOICE_PROCESS_SRV`. Default is **park**: SAP keeps a draft
  and the AP clerk posts it (the reference shows `(parked)`). `S4_SUBMIT_MODE=post` books it at once.
  A retry never creates a second invoice (it recognises its own by the header text), and the same vendor invoice number from
  another document is refused as a duplicate.
- Invoices WITH a PO go to PO items (one open item: the whole net amount; as many lines as items: line n to item n; otherwise
  the validation says it cannot be matched). Invoices WITHOUT a PO are booked to the G/L account you set.
- Not supported yet: credit notes, tax per line, attaching the PDF, single sign-on per user (invoices are posted by the technical user).

Before the first real run: `npm run check:s4` reads the system's `$metadata` and confirms every field name the app sends
exists. All SAP field names are in `srv/lib/s4-map.js` (`NAMES`). Parking needs a release that supports it; if the API refuses
status `A`, use `S4_SUBMIT_MODE=post` or ask your SAP team.
`npm run test:s4` tests all of this against a fake SAP (`test/fake-s4.js`); only a real tenant can prove SAP accepts the data.

### Checking the agent's lookups against the real system (read-only)

The exact check and the AI check look up supplier candidates (`searchParties`) and a supplier's open purchase orders
(`findOpenPurchaseOrders`). Both are tested against the fake SAP only, so check them once against Grow with a supplier
and a PO you choose. The check sends GET requests only and prints SAP numbers, names, counts and similarity scores:
no URL, destination detail, user, amount, quantity or SAP error text (an error shows its HTTP status only).

Run it as a Cloud Foundry task of the deployed app, so it uses the bound destination and settings and no secret
touches your machine:

```bash
cf run-task doc-extractor-srv --name check-agent-lookups \
  --command "npm run check:agent-lookups -- --supplier 'Domestic MY Supplier 1' --po 4500000174"
cf logs doc-extractor-srv --recent        # the output, source TASK/check-agent-lookups
```

`--supplier` takes a name (scored the way the exact check scores it, with what it would suggest) or a SAP supplier
number; `--po` (optional) is read and its supplier's open POs are listed, with whether the PO is among them;
`--target RISE` checks RISE instead. Exit code 0: every lookup answered; 1: a lookup failed; 2: wrong arguments or no
system configured.

Locally (optional): bind the destination service with `cds bind` (or set `S4_GROW_*` in `.env`), then
`npm run check:agent-lookups -- --supplier '...' --po ...`. `npm run test:agentlookups` tests the script against the
fake SAP.

## Not done yet

- Automatic retry of DOX failures (a failed extraction waits for the Extract button)
- The items above under "Not supported yet"

## Security

- `.env` and `*.postman_collection.json` are git-ignored. Never commit credentials.
- Use SAP sample documents only, never real client files.

## Review screen (freestyle)

`app/review/` is a plain HTML + JavaScript page (no framework, no build step) that talks to the same CAP service.
Open http://localhost:4004/review/index.html

- left: the PDF (PDF.js from a CDN) with a coloured box around every extracted value
- right: the fields, editable, with the confidence filter (0-51 / 51-80 / 80-100) which also hides boxes on the PDF
- click a field to highlight its box, click a box to jump to its field
- Save changes (draft edit + activate), Extract again, Submit to SAP (mock)

The Fiori Elements app in `app/documents/` is still there as an admin view.
## Roles (who may log in to the app)

Being able to sign in to the subaccount is not enough: the app needs the role `user` (or `admin`). In the BTP cockpit:
Security > Role Collections > create e.g. `DocExtractor User` containing the role `user` of this app, and `DocExtractor Admin`
containing `admin`; then assign the collection to people (or to an IdP group). Changing the roles of an already
deployed app needs the new xs-security.json deployed first (a normal `cf deploy` does that).

## Company deployment (AWS Singapore, ap21, PostgreSQL)

Same code as the trial; only `company.mtaext` and the settings service differ.

```bash
cf login -a https://api.cf.ap21.hana.ondemand.com --sso      # company login, no password in Git
cf target -o <company org> -s <space>
cf services                                                   # is there a PostgreSQL instance? name it in company.mtaext (default: db)
cf create-service postgresql-db <plan> db                     # only if none exists and your entitlements allow it
cf cups doc-extractor-config -p '{"STRICT_MODE":"true","DOX_URL":"...","DOX_TOKEN_URL":"...","DOX_CLIENT_ID":"...","DOX_CLIENT_SECRET":"..."}'
mbt build -t mta_archives
cf deploy mta_archives/doc-extractor_0.1.0.mtar -e company.mtaext -f
```

- Edit the route in `company.mtaext` first (`docu-ai-CHANGE-ME`, in two places).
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
- **The exact check** (`srv/lib/agent-rules.js`, `docs/agent-plan.md` D43 to D59) runs without any AI model, also with
  `AGENT_ENABLED=false`: a price, quantity or unit difference is explained with both values, the difference and this
  system's tolerance; a duplicate with SAP's invoice; a misspelt supplier is compared with SAP's candidates (case,
  punctuation and legal suffixes such as Sdn Bhd ignored) and suggested only when it is clearly ahead
  (`AGENT_RULES_MIN_SCORE`, default 0.85, and `AGENT_RULES_MIN_LEAD`, default 0.10, ahead of the next; never a blocked
  one); an invoice without a known PO gets one only when exactly one open PO of the supplier is in the invoice's
  currency, has its net amount within the price tolerance and items that fit. Otherwise the candidates are listed. Its
  suggestion is checked against SAP by the same program as the AI's, and the panel shows it as "Exact check · no AI".
  When a model is configured, it is asked only about what the exact check could not resolve; what it adds appears
  under the exact check as its own "AI check" part, which disappears (and cannot be applied) while the AI check is off.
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
  `AGENT_LIMIT_PER_DAY` (500 runs with the model per app instance; the exact check is not counted).


### Deploying from GitHub

Actions > deploy > Run workflow, on branch `main`. It runs the tests, builds the archive on Node 24 and deploys it to the
company dev space with `company.mtaext`. A run on any other branch only tests; pushes and pull requests never deploy.

The workflow reads five repository secrets (Settings > Secrets and variables > Actions) and stops before the build if one is missing:

| Secret | What it is |
|---|---|
| `CF_API` | the Cloud Foundry API endpoint of the company region |
| `CF_USER` | the technical user (see below) |
| `CF_PASS` | that technical user's password |
| `CF_ORG` | the company org |
| `CF_SPACE` | the dev space |

`CF_USER` must be a technical user created for this pipeline, with the Space Developer role in the dev space only: no other
space, no org roles. Never put a person's own login here. The workflow logs in with a user name and password, which a
personal SSO account cannot do, and a deploy must not depend on, or act as, one person.

## SAP behind the firewall: BTP Destination and Cloud Connector

Use this when the SAP system is not open to the internet (typical for RISE), or when you do not want the SAP password in
`doc-extractor-config`. The address and login live in a destination; the app only knows its name.

1. In the BTP cockpit of the subaccount: Connectivity > Destinations > New. Type HTTP, URL = the SAP base URL (for a system
   behind the Cloud Connector: the VIRTUAL host from the Cloud Connector mapping, e.g. `http://s4virtual:443`), Proxy Type
   `Internet` (reachable from the internet) or `OnPremise` (Cloud Connector), Authentication `BasicAuthentication` (the
   communication user) or `OAuth2ClientCredentials`. Additional property: `sap-client` = `100` (your client). Optional:
   `CloudConnectorLocationId` if the Cloud Connector uses a location id.
2. For `OnPremise`, the Cloud Connector admin must expose the virtual host and the path `/sap/opu/odata/sap/`
   (invoice, business partner and purchase order APIs).
3. Set `S4_RISE_DESTINATION=<destination name>` (or `S4_GROW_DESTINATION`) in `doc-extractor-config`, plus
   `S4_RISE_COMPANY_CODE`, `S4_RISE_TAX_CODE`, `S4_RISE_GL_ACCOUNT`. No URL or password needed.
4. The services `doc-extractor-destination` and `doc-extractor-connectivity` (plan lite) are created and bound by the MTA.
   If your subaccount has no entitlement for one of them, remove it from `mta.yaml` (resource and `requires`).
5. Restart, log in as an admin, open **Settings > Check SAP connection**. It runs from the deployed app, so it tests the destination and the Cloud Connector path the way submit will use them, and lists every field name SAP does not know. (`npm run check:s4` does the same locally for a system with a plain URL.)

Not supported: principal propagation (the destination must use a technical user). `npm run test:destination` tests this
against fake destination, connectivity and SAP services; only a real Cloud Connector proves the network path.
