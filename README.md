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

Then `mbt build` and `cf deploy mta_archives/*.mtar -e prod.mtaext` (or run the GitHub workflow). Check the srv log for
`settings from service doc-extractor-config` and that there is no "MOCK mode" warning.
To change a value: `cf uups doc-extractor-config -p '{...}'`, then `cf restart doc-extractor-srv`.

Users: everyone who logs in sees their own documents. For the `admin` role (sees all documents), create a role collection
in the BTP cockpit that contains the role `admin` of this app and assign it to the user.

A lost extraction (restart while it ran) is found again within a minute and re-run, at most `EXTRACT_MAX_ATTEMPTS` (3) times.

## Not done yet

- Real submit to Grow/RISE (BTP Destination + communication arrangement); `srv/lib/s4.js` is a mock
- Real validation against master data (vendor, PO); `srv/lib/validate.js` uses fake demo data, so in production real vendors are reported as unknown
- Automatic retry of DOX failures (a failed extraction waits for the Extract button)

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