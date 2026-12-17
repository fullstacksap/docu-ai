# Deployment

How Docu AI gets from this repository onto an SAP BTP Cloud Foundry space. For the big picture, see the [README](../README.md#architecture).

## Deploy with the MTA (any subaccount)

One-time setup in the target space:

```bash
cf create-service postgresql-db <plan> db        # skip if the instance "db" already exists
cf cups doc-extractor-config -p '{"DOX_URL":"...","DOX_TOKEN_URL":"...","DOX_CLIENT_ID":"...","DOX_CLIENT_SECRET":"...","LLM_API_KEY":"..."}'
```

Then `mbt build` and `cf deploy mta_archives/*.mtar -e prod.mtaext`. (The GitHub workflow does not use `prod.mtaext`: it deploys
`main` to the company dev space with `company.mtaext`, see "Deploying from GitHub Actions" below.) Check the srv log for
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

## Roles (who may log in to the app)

Being able to sign in to the subaccount is not enough: the app needs the role `user` (or `admin`). In the BTP cockpit:
Security > Role Collections > create e.g. `DocExtractor User` containing the role `user` of this app, and `DocExtractor Admin`
containing `admin`; then assign the collection to people (or to an IdP group). Changing the roles of an already
deployed app needs the new xs-security.json deployed first (a normal `cf deploy` does that).

## A second subaccount with its own settings (`company.mtaext`)

Same code; only the extension descriptor and the settings service differ. `company.mtaext` is a template: change the route and app names to your own before the first deploy.


```bash
cf login -a https://api.cf.<region>.hana.ondemand.com --sso   # SSO login, no password in Git
cf target -o <company org> -s <space>
cf services                                                   # is there a PostgreSQL instance? name it in company.mtaext (default: db)
cf create-service postgresql-db <plan> db                     # only if none exists and your entitlements allow it
cf cups doc-extractor-config -p '{"STRICT_MODE":"true","DOX_URL":"...","DOX_TOKEN_URL":"...","DOX_CLIENT_ID":"...","DOX_CLIENT_SECRET":"..."}'
mbt build -t mta_archives
cf deploy mta_archives/doc-extractor_0.1.0.mtar -e company.mtaext -f
```

- Edit the route in `company.mtaext` first (`docu-ai-company`, in two places) and `xsappname`.

For `STRICT_MODE` and the AI settings, see [ai.md](ai.md).

## Deploying from GitHub Actions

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

