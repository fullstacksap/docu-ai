# Document AI: UI5 freestyle UI

Put this folder in your CAP project as `app/ui5` (so `index.html` is at `app/ui5/webapp/index.html`).

## Run it

```powershell
cd C:\Users\MuhammadAriffAzman\cap_app\doc-cap
cds watch
```

- No backend needed: http://localhost:4004/ui5/webapp/index.html?mock=1
  (30 mock documents; every one opens the same 2-page sample invoice, adjusted so its flagged-field count matches the list.)
- Against your service: drop `?mock=1`.

UI5 loads from `https://ui5.sap.com/1.120/`. PDF.js 3.11 is vendored in `webapp/lib/pdfjs`.

**What was tested:** every screen was clicked through in headless Chromium against a local copy of OpenUI5 1.120 (nav on every route and deep link, collapse, Home 10 / Show more 25 / View all, stage links, search, folder filter, Extract dialog, review with keyboard N / Enter, stage change after review, reopen). Console shows no errors. **Not tested:** against your real OData service, and the colours against the real theme (my test copy had no theme CSS variables, so I injected Horizon's values for the screenshots).

Known harmless console noise: UI5 logs a few `selectedItem association` and `page stack is empty` warnings at startup (the side navigation has two lists, each gets the same selected key).

## Screens

| Screen | Where | Notes |
|---|---|---|
| Shell | `view/App.view.xml` | No header. Side navigation: Home, Documents, Ask AI, Settings (pinned at the bottom). Toggle collapses it; it starts collapsed under 1000px wide |
| Home | `view/Home.view.xml` | Search box (Enter opens Documents filtered), Extract button, stage bar, latest 10 documents. "Show more" gives 25, then "View all documents" |
| Documents | `view/Documents.view.xml` | Same rows as Home with filters: stage, folder, search. Query parameters: `#/documents?stage=review&folder=Catering&q=inv` |
| Rows | `view/DocTable.fragment.xml` | One table shared by Home and Documents |
| Extract | `view/ExtractDialog.fragment.xml`, `controller/ExtractDialog.js` | PDF + folder, opened from Home or Documents |
| Review | `view/Review.view.xml` | Unchanged apart from stage names; N / P next / previous flagged field, Enter confirms |
| Ask AI | `view/Ask.view.xml` | Prompt, chips, reply. Calls `model/chatbot.js`; says "not connected" until `CHATBOT_URL` is set |
| Settings | `view/Settings.view.xml` | Confidence threshold, auto-advance |

Not built yet: the floating chat, Ask AI analytics charts, Submit to Grow/RISE destinations, email intake.

## Stage logic (one rule, `model/stage.js`)

First match wins:

1. `submitted` is true: **Submitted**
2. no fields (`fieldCount` = 0): **Extracted** (nothing to review yet)
3. any flagged field still open (`flaggedCount` > 0): **Needs review**
4. otherwise: **Ready**

"Fields resolved %" = (fieldCount - flaggedCount) / fieldCount. A field counts as flagged while its confidence is under the threshold and nobody has confirmed it. This is deliberately "resolved", not "confirmed": most fields are confident and never get confirmed, so a "confirmed" percentage would show about 70% on a document that is ready to submit.

### Stage logic in CAP

The analytics service and the agent must use the same rule, so the counts should come from CAP, not be recomputed in the UI. A sketch (untested; entity and field names are guesses, adjust to your model):

```cds
entity DocumentStages as select from Documents as d {
  key d.ID, d.fileName, d.folder, d.createdAt, d.submitted, d.source, d.sender, d.subject, d.intakeStatus,
  (select count(*) from ExtractedFields f where f.document.ID = d.ID) as fieldCount : Integer,
  (select count(*) from ExtractedFields f
     where f.document.ID = d.ID and f.reviewed = false and f.confidence < 0.85) as flaggedCount : Integer
};
```

Expose that (or add the same two counts to `Documents`) and `api.js` picks up `fieldCount`, `flaggedCount` and `submitted` automatically. Until then it falls back to a free-text `status` column, with the % unknown.

## DOX result shape

`mock/dox-job.json` is in the shape of a SAP Document Information Extraction job result, and `model/doxMap.js` maps it to the UI's fields. The future importer should run the same mapping on real job results. The shape (field names, `rawValue`, relative `coordinates`) is from my knowledge of the DOX API, so **check it against your Swagger UI before relying on it**; unknown field names fall back to a readable label under "Other".

## Where to plug in your backend

Everything that touches OData is `webapp/model/api.js`; the `CONFIG` block at the top holds the service path and entity names. These are assumptions, adjust to your `srv`:

- Entities `Documents`, `ExtractedFields`, `LineItems`; FK `document_ID`
- Document: `ID, fileName, folder, createdAt, pages, submitted, fieldCount, flaggedCount, source, sender, subject, intakeStatus`; PDF at `Documents(<id>)/content`
- Field: `ID, group, label, value, confidence, page, bbox, reviewed`; `bbox` normalised 0..1 from the top-left as `{x,y,w,h}`
- Save: `PATCH ExtractedFields(<id>)` with `{ value, reviewed }`
- Submit: bound action `ReviewService.submit` on `Documents` with `{ target: "Grow" | "RISE" }`
- Upload: `POST Documents`, then `PUT Documents(<id>)/content`

## Later

- **Chatbot:** set `CHATBOT_URL` in `model/chatbot.js` (contract in that file).
- **BPA inbox:** a new route + view, and an item in `App.view.xml`.
- **Grow / RISE:** the UI sends only `target`; resolving it to a destination belongs in the CAP `submit` handler.
- **Deploy:** serve `app/ui5/webapp` through the approuter the same way as `app/review`.
