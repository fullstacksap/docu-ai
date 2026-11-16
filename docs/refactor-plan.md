# Docu AI: refactor to CAP standard + Fiori elements

Branch: `refactor/cap-standard` (from `main`). The old UI stays deployed until the new one matches it.

## Why (the one-paragraph version for stakeholders)

The app works and the demo is accepted. The next owner is a Fiori/UI5 developer, so the code has to follow
the patterns every SAP developer already knows: CAP services with annotations, SAP APIs imported as remote
services, Fiori elements for the standard screens. Only the parts no standard floorplan can do (side-by-side
review, batch upload) stay custom, isolated in clearly named folders.

## Decisions (architecture decision records, short form)

| # | Decision | Alternatives considered | Why |
|---|----------|------------------------|-----|
| 1 | Hybrid UI: Fiori elements List Report + Object Page, review screen as a custom page in the same app | Full FE; keep freestyle | FE covers list/detail for free (variants, Excel, personalization); no floorplan does PDF-side-by-side review |
| 2 | No draft for now: the Object Page is read-only with actions, and editing stays in the review screen (per-field save) | Draft only on the Object Page; draft everywhere | Draft adds tables, and the database is the shared doc-extractor-db instance. Reviewers confirm field by field, so draft would also change how they work for no gain |
| 3 | SAP APIs via `cds import` + `cds.connect.to()`. The system comes from the settings per target (`S4_GROW_DESTINATION=GROW` in the company deployment), not from `package.json`. SAP is always called as the destination's technical user. Our own code still fetches the CSRF token (so the timeout counts per request), pre-checks the destination (for its error messages), and handles OAuth URL targets, `$metadata` and the Journal Entry SOAP calls | Hand-written HTTP client for everything; CAP's built-in CSRF | Typed entities, standard destination/auth handling, mockable in tests |
| 4 | Actions (`validate`, `submit`, `setType`, also `extract`, `setSupplier`) stay bound actions on Documents (already the case, nothing to convert) | Unbound functions | FE shows bound actions as buttons with no UI code |
| 5 | Handlers split by concern under `srv/handlers/` | One review-service.js | Each file has one reason to change; easier to review and test |
| 6 | Tests with `cds.test` + a fake SAP | Manual testing | The next owner can change things without fear |
| 7 | `STRICT_MODE` means "never show sample or fake data", nothing more. DOX and SAP submit still refuse when they are not configured, because the only thing they could return is a sample. Ask AI without an AI key answers by fixed rules (`srv/lib/ask-rules.js`), in strict mode too | Keep the old meaning ("a feature that is not configured is off"), so Ask AI refuses without a key; keep the canned mock answer outside strict mode | The rule answers are real data, read through the same read-only tools as the AI and as the logged-in user, and nothing leaves the system. The company runs strict with no AI key until a provider is approved: under the old meaning its users got nothing from Ask AI. The canned answer was removed: nothing could reach it any more, and it was the one fake answer left |

## Target structure

```
db/                    schema.cds
srv/
  review-service.cds   service + actions
  annotations/         UI annotations (or app/documents/annotations.cds)
  handlers/            documents, extraction, validation, submit, partners, sap-status, ask
  sap/                 supplier-invoice, sales-order, business-partner, purchase-order, billing, payment
  external/            imported $metadata (cds import)
  dox/  ai/  rules/  lib/
app/
  documents/           Fiori elements app (List Report + Object Page)
    ext/review/        custom page: PDF viewer + fields + line items (split controllers)
    ext/upload/        custom action: batch upload dialog
test/ unit/ integration/ data/
docs/                  this plan, how-to-add-a-field, how-to-add-a-doc-type, how-to-point-at-a-new-SAP
```

## Steps

1. **Backend** (2–3 days): import the 5 APIs ($metadata from Grow), remote services, bound actions, split handlers, cds.test.
2. **List Report + Object Page** (3–4 days): annotations, value help, criticality, actions.
3. **Review screen as custom page** (3–4 days): move and split the controller.
4. **Handover pack** (1–2 days): README how-tos, local run with fake SAP.

## Later (decided not to build now)

- **Rules as the first tier in front of the AI model.** Today it is one or the other: with an AI key every question goes to
  the model, without one every question goes to the rules (`srv/lib/ask-rules.js`). Later the rules could answer first even
  when a key is set (counts, lists, totals: exact, instant, free, nothing sent out) and only questions they do not
  understand would go to the model. Not built now: it changes answers for users who have the AI today, and the rules would
  first need a reliable "I do not understand this" signal instead of the help text. The AI path is unchanged.

## Needed from Mars

- `$metadata` of API_SUPPLIERINVOICE_PROCESS_SRV, API_BUSINESS_PARTNER, API_PURCHASEORDER_PROCESS_SRV,
  API_SALES_ORDER_SRV, API_BILLING_DOCUMENT_SRV (from Grow: `<service>/$metadata`, saved as .edmx).
- Laptop linked to this chat (or a zip of the latest repo) so the branch starts from what's deployed.
