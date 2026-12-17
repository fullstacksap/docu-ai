# Connecting SAP S/4HANA (Grow or RISE)

One deployment talks to one SAP system: SAP S/4HANA Cloud Public Edition (GROW with SAP) or SAP S/4HANA Cloud Private Edition (RISE with SAP). The target is a setting, not a choice per document.

## Settings and what changes once a system is connected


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
