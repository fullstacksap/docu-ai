<div align="center">

# Docu AI

**Turn supplier invoices, customer purchase orders and payment advices into checked SAP S/4HANA documents.**
Extract with SAP Document Information Extraction, review side by side with the PDF, validate against the live SAP system, then park or post.

[![CI](https://github.com/fullstacksap/docu-ai/actions/workflows/deploy.yml/badge.svg)](https://github.com/fullstacksap/docu-ai/actions/workflows/deploy.yml)
![SAP CAP](https://img.shields.io/badge/SAP%20CAP-Node.js-0070F2)
![SAPUI5](https://img.shields.io/badge/UI-SAPUI5%20%2B%20Fiori%20elements-0070F2)
![SAP BTP](https://img.shields.io/badge/runs%20on-SAP%20BTP%20Cloud%20Foundry-0070F2)
![Node](https://img.shields.io/badge/node-%E2%89%A522-339933)
[![License: MIT](https://img.shields.io/badge/license-MIT-green)](LICENSE)

Part of the [fullstackSAP](https://fullstacksap.com) labs.

</div>

---

## Contents

- [Why it exists](#why-it-exists)
- [What it does](#what-it-does)
- [Architecture](#architecture)
- [Key design decisions](#key-design-decisions)
- [Tech stack](#tech-stack)
- [Repository layout](#repository-layout)
- [Getting started](#getting-started)
- [Configuration](#configuration)
- [Development lifecycle](#development-lifecycle)
- [Testing](#testing)
- [Deployment](#deployment)
- [Security and data protection](#security-and-data-protection)
- [Operations](#operations)
- [Roadmap and known limits](#roadmap-and-known-limits)
- [Contributing](#contributing) · [License](#license)

---

## Why it exists

Accounts-payable teams still key invoices into SAP by hand. Extraction alone doesn't fix that: a field read wrongly
from a PDF just becomes a wrong posting faster. Docu AI adds the missing two steps: it **checks every extracted
document against the live SAP system** (vendor, purchase order, price, quantity, duplicates) and **keeps a person in
charge of the final decision**. AI helps explain and fix the exceptions, never posts on its own.

## What it does

| Document | Extracted with | Posted to SAP as | SAP API |
|---|---|---|---|
| Supplier invoice | DOX `SAP_invoice_schema` | Supplier invoice, parked (default) or posted | `API_SUPPLIERINVOICE_PROCESS_SRV` |
| Customer purchase order | DOX `SAP_purchaseOrder_schema` | Sales order | `API_SALES_ORDER_SRV` |
| Payment advice | DOX `SAP_paymentAdvice_schema` | Journal entry (incoming payment) | Journal Entry bulk create (SOAP) |

- **Upload and classify.** A PDF is hashed (re-uploads are flagged `Duplicate`) and typed by rules. If the rules are
  unsure, an optional model gives a second opinion; still unsure, the document waits in `Needs type` for a person.
- **Extract.** The PDF goes to SAP Document Information Extraction. The job is polled and the header fields and line
  items are stored with confidence and their position on the page. A job lost in a restart is picked up again.
- **Review.** The PDF sits next to the fields with a box around every extracted value. A person corrects values;
  the original DOX value is kept for audit.
- **Validate.** Asks SAP: does the vendor exist and is it unblocked, is the PO open and this vendor's, do currency,
  company code, unit price and quantity match, is this invoice already in SAP?
- **AI check (optional).** When validation finds a problem, an agent running on your own SAP AI Core model looks it
  up with read-only SAP tools and proposes a fix. Code re-checks the fix against SAP before a person sees it; a person
  applies or dismisses it.
- **Submit.** Parks the invoice for the AP clerk (or posts it). A retry never creates a second invoice.
- **Ask AI.** Questions over your documents ("How many invoices from X failed this month?"). Fixed rules answer
  the common questions exactly with no AI; only what the rules decline goes to the model.

## Architecture

### System context

```mermaid
flowchart LR
    user(["AP clerk / reviewer"])

    subgraph btp["SAP BTP subaccount · Cloud Foundry"]
        direction LR
        wz["SAP Build Work Zone<br/>launchpad tiles"]
        ar["Approuter"]
        h5[("HTML5 Application<br/>Repository<br/>UI5 apps")]
        uaa["XSUAA<br/>roles: user, admin"]
        srv["CAP service (Node.js)<br/>ReviewService · OData V4"]
        pg[("PostgreSQL<br/>documents, fields, history")]
        cfg[["doc-extractor-config<br/>user-provided service"]]
        dest["Destination +<br/>Connectivity"]
        dox["SAP Document<br/>Information Extraction"]
        aic["SAP AI Core<br/>self-hosted model"]
    end

    cc["Cloud Connector"]
    grow[("S/4HANA Cloud<br/>Public Edition<br/>GROW")]
    rise[("S/4HANA Cloud<br/>Private Edition<br/>RISE")]

    user --> wz --> ar
    ar -- "static files" --> h5
    ar -- "login, JWT" --> uaa
    ar -- "/odata/v4/review" --> srv
    srv --> pg
    cfg -. "settings at start-up" .-> srv
    srv -- "PDF in, fields out" --> dox
    srv -- "Ask AI, AI check" --> aic
    srv --> dest
    dest -- "internet" --> grow
    dest -- "on-premise proxy" --> cc --> rise
```

One deployment is connected to **one** SAP system, GROW or RISE, chosen by settings. A company runs one or the other,
so it is never a per-document choice.

### One document, end to end

```mermaid
sequenceDiagram
    autonumber
    actor P as Reviewer
    participant UI as UI5 app
    participant S as CAP service
    participant D as SAP DOX
    participant SAP as S/4HANA
    participant AI as AI Core model

    P->>UI: Upload PDF
    UI->>S: create document + content
    S->>S: hash (duplicate?) and classify
    S->>D: POST /document/jobs
    loop until DONE
        S->>D: GET job status
    end
    D-->>S: header fields + line items
    P->>UI: Open, correct fields, Validate
    UI->>S: validate()
    S->>SAP: vendor, purchase order, existing invoices (read)
    SAP-->>S: master and transactional data
    opt validation found a problem and AI is on
        S->>AI: explain + propose (read-only tools)
        AI-->>S: proposal
        S->>SAP: re-check the proposal
        S-->>UI: AI check panel
        P->>UI: Apply or Dismiss
    end
    P->>UI: Submit
    UI->>S: submit()
    S->>SAP: create supplier invoice (park or post)
    SAP-->>S: document number
    S-->>UI: Submitted
```

### Document lifecycle

```mermaid
stateDiagram-v2
    [*] --> Uploaded
    Uploaded --> Duplicate: same file seen before
    Uploaded --> NeedsType: classifier unsure
    NeedsType --> Extracting: person sets the type
    Uploaded --> Extracting
    Extracting --> Extracted: DOX job done
    Extracting --> Failed: DOX error, attempts used up
    Failed --> Extracting: Extract again
    Extracted --> Reviewed: person edits and saves
    Extracted --> Submitted: validation passes
    Reviewed --> Submitted: validation passes
    Submitted --> [*]
```

## Key design decisions

Each decision is written up with alternatives and reasons in [docs/agent-plan.md](docs/agent-plan.md) and
[docs/refactor-plan.md](docs/refactor-plan.md). The short version:

| Decision | Chosen | Instead of | Why |
|---|---|---|---|
| Who checks a document | Deterministic rules against live SAP data | Letting an LLM judge | Rules are repeatable and auditable; the AI only sees the exceptions, so cost scales with problems, not volume |
| What the AI may do | Read-only SAP lookups, structured proposal, re-checked by code | Free-text advice, write access | The worst case of a bad or manipulated answer is a rejected suggestion, never a wrong posting |
| Where the model runs | Own model on SAP AI Core, enforced by `STRICT_MODE` | External LLM APIs | Document data stays in the customer's BTP account, even if someone configures a key by mistake |
| Default submit mode | Park (draft) | Post directly | The AP clerk keeps the final approval inside SAP |
| SAP connectivity | BTP Destination (+ Cloud Connector for RISE) | URL and password in config | Works behind the firewall, no SAP credentials in the app's settings |
| UI | Freestyle UI5 for the review screen, Fiori elements for lists | One framework everywhere | The PDF-next-to-fields review needs custom layout; standard lists stay cheap for a Fiori developer to maintain |
| Database | PostgreSQL on BTP | SAP HANA Cloud | Fits the available BTP entitlements and a document workload with no analytics needs; CAP keeps the code database-agnostic, so HANA Cloud stays a configuration change |
| Ask AI | Rules first, model second | Model for every question | Exact, free answers for common questions; still works with AI switched off |

## Tech stack

| Layer | Technology |
|---|---|
| Backend | SAP Cloud Application Programming Model (CAP) on Node.js, OData V4 |
| Frontend | SAPUI5 freestyle app (Home, Documents, Review, Ask AI, Settings) and a Fiori elements list app, PDF.js |
| Persistence | PostgreSQL (`@cap-js/postgres`) on BTP, SQLite locally |
| Extraction | SAP Document Information Extraction |
| AI | SAP AI Core (self-hosted model) in production; OpenAI-compatible providers for local development |
| SAP integration | S/4HANA OData V2 APIs via SAP Cloud SDK, BTP Destination and Connectivity services |
| Platform | SAP BTP Cloud Foundry, MTA, approuter, HTML5 Application Repository, XSUAA, SAP Build Work Zone |
| CI/CD | GitHub Actions: full test suite on every push and PR, manual deploy of `main` |

## Repository layout

```text
.
├── app/
│   ├── ui5/            SAPUI5 freestyle app: Home, Documents, Review, Ask AI, Settings
│   └── documents/      Fiori elements list app (admin view)
├── db/schema.cds       Domain model: Documents, ExtractedFields, Schemas, History, Notifications
├── srv/
│   ├── review-service.cds   OData V4 API (ReviewService) and its actions
│   ├── handlers/       One file per concern: extraction, validation, submit, agent, ask, ...
│   ├── lib/            Domain logic: dox, classify, validate, match-rules, s4-*, agent, llm-client, ...
│   └── external/       Imported S/4HANA API models (EDMX + CDS)
├── test/               Unit, fake-backed and browser tests; integration/ runs in one cds.test process
├── test-data/          Mock DOX jobs and synthetic PDFs
├── samples-grow/       Generators for sample documents matching an SAP demo tenant
├── docs/               Design docs and runbooks
├── .deploy/app-router/ Approuter
├── mta.yaml            Multi-target application descriptor
└── *.mtaext            Per-landscape extension descriptors
```

## Getting started

**Prerequisites:** Node.js 22 or later (CI and production use 24), npm. For deploying: the Cloud Foundry CLI with the
MultiApps plugin and `mbt`.

```bash
git clone https://github.com/fullstacksap/docu-ai.git
cd docu-ai
npm ci
npx cds deploy          # creates the local SQLite database
npm start               # mock mode: no SAP, DOX or AI credentials needed
```

Open <http://localhost:4004/ui5/webapp/index.html>. The OData service is at <http://localhost:4004/odata/v4/review/>.

With nothing configured, **everything is mocked**: DOX returns a recorded job for SAP's sample invoice, the SAP system
is a set of demo vendors and POs, and Submit returns a `MOCK-...` reference. To try real services, copy
`.env.example` to `.env` and fill in only what you have.

To log in as different users locally (two users and an admin):

```bash
NODE_ENV=multiuser npm start     # users ana, ben (role user) and ceo (role admin), password = user name
```

## Configuration

Locally the settings come from `.env`; on Cloud Foundry from the user-provided service `doc-extractor-config`
(`srv/lib/bind-env.js`). All are optional; anything missing falls back to mock mode, except under `STRICT_MODE`,
where a missing setting makes the feature refuse instead of faking data.

| Group | Keys | Details |
|---|---|---|
| Extraction | `DOX_URL`, `DOX_TOKEN_URL`, `DOX_CLIENT_ID`, `DOX_CLIENT_SECRET` | `srv/lib/dox.js` |
| SAP system | `S4_<TARGET>_DESTINATION` or `_URL` + login, `_COMPANY_CODE`, `_TAX_CODE`, `_GL_ACCOUNT`, `S4_SUBMIT_MODE` (`TARGET` = `GROW` or `RISE`) | [docs/sap-integration.md](docs/sap-integration.md) |
| AI | `STRICT_MODE`, `AICORE_*`, `AGENT_ENABLED`, `LLM_API_KEY` (local only) | [docs/ai.md](docs/ai.md) |
| Matching | `MATCH_PRICE_TOLERANCE_PCT`, `MATCH_PRICE_TOLERANCE_ABS`, `MATCH_QTY_TOLERANCE_PCT`, `MATCH_PO_REQUIRED` | `srv/lib/match-rules.js` |
| Operations | `EXTRACT_MAX_ATTEMPTS`, `NOTIFICATION_RETENTION_DAYS`, `ASK_LIMIT_PER_MIN` | `srv/lib/config.js` |

The full list with comments is in [.env.example](.env.example).

## Development lifecycle

```mermaid
flowchart LR
    plan["Plan<br/>design doc:<br/>What / Alternatives / Why"] --> build["Build<br/>feature branch"]
    build --> test["Test<br/>local + fakes"]
    test --> pr["Pull request<br/>CI must pass,<br/>review"]
    pr --> merge["Merge to main"]
    merge --> release["Release<br/>manual deploy<br/>from main"]
    release --> operate["Operate<br/>health checks,<br/>recovery"]
    operate -. "findings" .-> plan
```

1. **Plan.** Anything bigger than a fix starts as a design section in `docs/` with each decision written as
   *What / Alternatives / Why*, plus the one sentence a non-technical stakeholder needs.
2. **Build.** Work on a branch named `feat/…`, `fix/…`, `docs/…`, `chore/…` or `refactor/…`. Commits follow
   [Conventional Commits](https://www.conventionalcommits.org/) (`feat(agent): …`, `fix(s4): …`).
3. **Test.** Run the tests for what you touched (see [Testing](#testing)). New behaviour comes with a test against a
   fake, never against a live tenant.
4. **Review.** Open a pull request into `main`. The CI workflow runs the whole suite and a production build; it must
   be green before merge.
5. **Release.** `main` is always deployable. A deploy is a manual run of the workflow on `main`
   (see [Deployment](#deployment)), so nothing reaches a landscape without a person choosing to.
6. **Operate.** Check the SAP connection from Settings, watch the logs for mock-mode warnings, and let the recovery
   jobs re-run lost work.

## Testing

Real SAP, DOX and AI Core are replaced by local fakes, so the whole suite runs in CI without any tenant. (The browser tests load UI5 from `ui5.sap.com`.)

| Layer | What it proves | Run |
|---|---|---|
| Integration (in-process `cds.test`) | Service actions, Ask AI tiers, agent runs, matching, Fiori drafts | `npm run test:integration` |
| SAP path against a fake S/4 | Payloads, park/post, duplicate guard, metadata field names | `npm run test:s4`, `test:match`, `test:agenttools` |
| Connectivity against fake BTP services | Destination and Cloud Connector routing | `npm run test:destination`, `test:sapcheck` |
| AI client against scripted models | Providers, strict mode, AI Core request shape | `npm run test:llm`, `test:aicore`, `test:classify` |
| Running server | Smoke, access per role, strict mode, failed submit | `npm start` then `npm test`, `test:access`, `test:strict` |
| Browser (headless Chromium) | UI5 apps behind the real approuter, AI check panel | `npm run test:approuter`, `test:agentpanel` |
| Production build | The deployable bundle loads the way production loads it | `mbt build` then `npm run test:prodmodel` |

Against a real system, before going live:

```bash
npm run check:s4     # every field name the app sends exists in the system's $metadata
npm run check:dox    # DOX credentials and schemas
npm run check:llm    # the AI Core deployment answers in the expected shape
```

The fakes prove the app's side of each contract; only a real tenant proves SAP accepts the data.

## Deployment

```bash
mbt build -t mta_archives
cf deploy mta_archives/doc-extractor_0.1.0.mtar -e prod.mtaext
```

The MTA creates or binds XSUAA, Destination, Connectivity and the HTML5 Application Repository; PostgreSQL and the
`doc-extractor-config` settings service are created once per space. From GitHub: **Actions › deploy › Run workflow**
on `main` runs the full suite, builds, and deploys with a technical user stored in repository secrets.

Full runbook, roles and Work Zone setup: [docs/deployment.md](docs/deployment.md).

## Security and data protection

- **No credentials in Git.** `.env`, `default-env.json` and Postman collections are ignored; on BTP every secret lives
  in a bound service. CI deploys with a technical user that has Space Developer in one space only.
- **Authorisation.** XSUAA roles `user` (sees own documents) and `admin` (sees all). Users without a role collection
  can't open the app, even if they can sign in to the subaccount.
- **`STRICT_MODE=true` on every real system.** No sample or fake data is ever shown, and the only AI model that may
  be called is your own deployment on SAP AI Core. An external `LLM_API_KEY` is ignored and the start-up log says so.
- **AI is read-only and optional.** The agent can look up SAP data but not change it; posting is always a person's
  action. `AGENT_ENABLED=false` switches the AI check off per deployment, and the rule checks keep running.
- **Test data only.** Use SAP sample documents or synthetic ones (`test-data/`, `samples-grow/`), never real
  business documents.

Found a vulnerability? See [SECURITY.md](SECURITY.md).

## Operations

| Situation | What happens / what to do |
|---|---|
| App restarted during an extraction | Found within a minute and re-run, up to `EXTRACT_MAX_ATTEMPTS` (3) |
| App restarted during an AI check | Re-run, up to 3 attempts |
| AI model unreachable | Ask AI and the AI check pause for `LLM_PAUSE_MS` (5 min) and fall back to rules |
| Is SAP reachable from BTP? | Log in as admin, **Settings › Check SAP connection**: tests the destination and Cloud Connector path that submit uses |
| Unsure the app is using real services | The srv log prints `settings from service doc-extractor-config` and warns when anything runs in mock mode |

## Roadmap and known limits

- **Email intake** through SAP Integration Suite (fetch mail, check file format) and **approvals** in SAP Build
  Process Automation.
- **Joule**: expose the document status and AI check as Joule-ready actions ([agent-plan §6a](docs/agent-plan.md)).
- **Three-way match** with goods receipts. Until then validation is a two-way match (document against PO).
- Not supported yet: credit notes, tax per line, attaching the PDF to the SAP document, principal propagation
  (invoices are posted by a technical user).

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) for the branch, commit and test rules.

## License

[MIT](LICENSE) © ary(i)ff
