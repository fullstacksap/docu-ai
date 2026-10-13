# Document AI: UI5 freestyle UI

Drop this folder into your CAP project as `app/ui5` (so `index.html` is at `app/ui5/webapp/index.html`).

## Run it

```powershell
cd C:\Users\MuhammadAriffAzman\cap_app\doc-cap
cds watch
```

- Without your backend: http://localhost:4004/ui5/webapp/index.html?mock=1
  Uses `webapp/mock/*.json` and a sample 2-page invoice. Every mock document opens that same invoice (3 fields are flagged, 2 of them deliberately wrong).
- With your service: drop `?mock=1`.

UI5 itself loads from `https://ui5.sap.com/1.120/`; PDF.js 3.11 is vendored in `webapp/lib/pdfjs` (no CDN). This was **not** run in a browser while building it (the UI5 CDN was unreachable from my sandbox), so expect to fix a few small things on first load. Browser console first.

## What is in it

| Screen | File | Notes |
|---|---|---|
| Shell | `view/App.view.xml` | `sap.f.ShellBar` + search (suggests files and folders, Enter opens Inbox filtered), `sap.tnt.SideNavigation` (Home, Inbox, Folders, Submitted, Upload; Settings pinned at the bottom) |
| Home | `view/Home.view.xml` | AI strip (prompt + chips), count tiles, recent documents |
| Inbox / Submitted | `view/Inbox.view.xml` | One view, two router targets. Status filter, text filter, folder filter |
| Folders | `view/Folders.view.xml` | Folder list with file counts and flagged counts |
| Upload | `view/Upload.view.xml` | PDF + optional folder |
| Review | `view/Review.view.xml` | PDF.js left (page strip with flagged-count badges, zoom, field highlight), right: progress, Needs-attention queue, grouped fields, line items. Footer: target (Grow/RISE) + Submit |
| Settings | `view/Settings.view.xml` | Confidence threshold, auto-advance (saved in localStorage) |

Review keys: **N / P** next / previous flagged field (when not typing), **Enter** confirm and move on, editing a value confirms it.

## Where to plug in your backend

Everything that touches OData is in `webapp/model/api.js`; the top `CONFIG` block holds the service path and entity names. These are **assumptions**, adjust to your `srv`:

- Entities `Documents`, `ExtractedFields`, `LineItems`; FK `document_ID`
- Document fields: `ID, fileName, folder, status, pages, attention, createdAt`; media at `Documents(<id>)/content`
- Field fields: `ID, group, label, value, confidence, page, bbox, reviewed`. `bbox` is normalised 0..1 from the top-left as `{x,y,w,h}` (or `[x,y,w,h]`); no bbox just means no highlight
- Save: `PATCH ExtractedFields(<id>)` with `{ value, reviewed }`
- Submit: bound action `ReviewService.submit` on `Documents` with `{ target: "Grow" | "RISE" }`
- Upload: `POST Documents`, then `PUT Documents(<id>)/content`

If your DOX result stores boxes in page points rather than 0..1, convert in `normField`.

CSRF: `api.js` fetches a token from the service root. If the approuter route has `csrfProtection: false`, that is harmless.

## Later

- **Chatbot:** set `CHATBOT_URL` in `model/chatbot.js`. The AI strip posts `{ prompt, context }` and shows `answer`. Until then it says the chatbot isn't connected.
- **BPA inbox:** add a route + view next to Inbox and a `NavigationListItem` in `App.view.xml`.
- **Grow / RISE destinations:** the UI only sends `target`; resolving it to a BTP destination belongs in the CAP handler behind `submit`.
- **Deploy:** serve `app/ui5/webapp` through the approuter the same way you serve `app/review` today.
