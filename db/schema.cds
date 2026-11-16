namespace docx;

using { cuid, managed } from '@sap/cds/common';

type DocStatus : String enum {
  Uploaded;
  NeedsType = 'Needs type';   // classifier unsure (< 0.8) or no text layer: waits for setType, outside the normal stages
  Extracting;
  Extracted;
  Reviewed;
  Submitted;
  Duplicate;
  Failed;
}

entity Documents : cuid, managed {
  fileName      : String(255);
  mimeType      : String(100);
  fileSize      : Integer;
  fileHash      : String(64);
  duplicateOf   : UUID;
  content       : LargeBinary
                  @Core.MediaType                  : mimeType
                  @Core.ContentDisposition.Filename: fileName
                  @Core.ContentDisposition.Type    : 'inline';   // show in the browser/viewer instead of downloading
  status        : DocStatus default #Uploaded;
  errorText     : String(500);
  extractAttempts : Integer default 0;   // automatic restarts of a lost extraction (srv/lib/recovery.js)
  source        : String(20) default 'Manual';   // Manual | Inbox
  docType       : String(30) default 'invoice';   // the type actually used for extraction
  typeChosen    : Boolean default false;           // a person picked the type (upload or setType): never reclassified
  // classifier result (srv/lib/classify-step.js); null while CLASSIFY_ENABLED is off. Read-only in the service.
  suggestedType      : String(30);
  classifyConfidence : Decimal(5,4);   // 0..1; the UI shows it as a percentage
  classifyMethod     : String(10);     // rules | llm | none
  folder        : String(100) default 'Unfiled';   // grouping shown in the UI
  // filled from the DOX job
  doxJobId      : String(60);
  schemaName    : String(100);
  schemaVersion : String(10);
  pageCount     : Integer;
  // copied from the extracted header fields (senderName, purchaseOrderNumber) so search and Ask AI can query them directly
  supplierName        : String(500);
  purchaseOrderNumber : String(50);
  // the SAP supplier this invoice goes to, or the SAP customer of a purchase order / payment advice:
  // picked on the review screen, or matched automatically. Submit uses it.
  sapSupplier         : String(10);
  sapSupplierName     : String(80);
  // payment advice: the incoming payment SAP posted ("1400000012/2026"), kept even when the clearing after it failed,
  // so a retry never posts the payment twice (srv/lib/s4-payment.js)
  sapPaymentRef       : String(40);
  // result of the last validation (srv/lib/validate.js). validationStatus null = not validated yet
  validationStatus    : String(10);    // Valid | Invalid
  validationTarget    : String(10);    // Grow | RISE: validation depends on the target system
  validationIssues    : LargeString;   // JSON: [{ field, severity, code, message, source }]
  payloadHash         : String(64);    // hash of the payload that was validated; submit sends exactly that payload
  validatedAt         : Timestamp;
  // the checking agent (docs/agent-plan.md, section 5): the latest AI check of this document, written by the server only.
  // agentResult is JSON: { version, fingerprint (of the field values it was about, srv/lib/agent-state.js),
  // explanations, proposal, trace, error, ... }. History has a line for every run.
  agentStatus         : String(12);    // null | Running | Explained | Proposed | Applied | Dismissed | Failed
  agentResult         : LargeString;
  agentAt             : Timestamp;
  // filled when submitted (mock for now)
  submittedRef  : String(100);
  submittedAt   : Timestamp;
  fields        : Composition of many ExtractedFields on fields.document = $self;
}

entity ExtractedFields : cuid {
  document       : Association to Documents;
  lineNo         : Integer default 0;   // 0 = header field, 1..n = line item number
  category       : String(40);
  name           : String(60);          // technical name, e.g. documentNumber
  label          : String(100);
  type           : String(20);          // string | number | date
  extractedValue : String(500);         // what DOX returned (never edited)
  value          : String(500);         // final value after user correction
  reviewed       : Boolean default false; // a person checked or corrected this value
  confidence     : Decimal(5,4);
  page           : Integer;
  x              : Decimal(9,6);        // coordinates are fractions of the page (0..1)
  y              : Decimal(9,6);
  w              : Decimal(9,6);
  h              : Decimal(9,6);
}

// ---- DOX schemas (local copy) --------------------------------------------------------------------
// One row per schema and version. The three SAP schemas are seeded at start from srv/lib/schemas/*.json
// (srv/lib/schemas.js); other schemas (a customer's own, or another user's on a shared instance) come from the
// read-only DOX sync later and are flagged isSAP = false, i.e. custom.
// resolveSchemaFromTable (srv/lib/resolve-schema.js) reads the active SAP row per type; the sync fills the rest.
entity Schemas {
  key name     : String(100);
  key version  : String(10);
  schemaId     : String(60);      // id DOX gave the schema
  documentType : String(30);      // invoice | purchaseOrder | paymentAdvice | custom ...
  isSAP        : Boolean default false;   // false = custom schema
  active       : Boolean default true;
  fieldCount   : Integer;         // header fields
  lineFieldCount : Integer;
  fieldsJson   : LargeString;     // JSON: { headerFields: [{name, formattingType}], lineItemFields: [...] }
  syncedAt     : Timestamp;
}

// ---- field counts per document ------------------------------------------------------------------
// The ONE place where "flagged" is defined and where the confidence threshold (0.85) is written.
// Header fields only (lineNo = 0). A field is flagged while nobody has confirmed it (reviewed) and either
// its confidence is below the threshold or its value is empty. The service reads fieldCount, flaggedCount
// and the stage from here (srv/review-service.cds), so they cannot drift apart.
// Keep 0.85 equal to the default in app/ui5/webapp/model/settings.js until the slider reads it from the server.
entity DocumentCounts as select from Documents as d {
  key d.ID,
  (select count(*) from ExtractedFields as f
     where f.document.ID = d.ID and f.lineNo = 0) as fieldCount : Integer,
  (select count(*) from ExtractedFields as f
     where f.document.ID = d.ID and f.lineNo = 0
       and (f.reviewed is null or f.reviewed = false)
       and (f.confidence is null or f.confidence < 0.85 or f.value is null or f.value = '')) as flaggedCount : Integer
}

// ---- SAP supplier for a name on an invoice ---------------------------------------------------------
// When a person picks the SAP supplier for a document, the name printed on that invoice is remembered here, so the
// next invoice with the same name is matched without asking (srv/lib/s4-lookup.js findVendors). Per target system,
// because Grow and RISE have their own supplier numbers.
entity SupplierAliases {
  key target       : String(10);    // Grow | RISE
  key alias        : String(255);   // the name as printed, normalised: lower case, no punctuation, single spaces
  supplier         : String(10);    // SAP supplier number
  supplierName     : String(80);    // SAP supplier name, for display
  createdBy        : String(255);
  createdAt        : Timestamp @cds.on.insert: $now;
}

// ---- what happened to a document (History on the review screen) ----------------------------------
// Written by the server only (srv/review-service.js logHistory), so everyone sees the same list and nobody can
// change it from the browser. documentID is a plain id, like the notifications: deleting a document removes its rows.
entity DocumentHistory : cuid {
  documentID : UUID;
  changedAt  : Timestamp @cds.on.insert: $now;
  userId     : String(255);         // login id, or 'system' for background work (extraction)
  userName   : String(100);         // first name for display, or 'System'
  text       : String(500);         // e.g. "Changed Gross Amount: 100.00 -> 1000.00"
}

// ---- notifications (the bell) ------------------------------------------------------------------
// One row per background event, for one user. The recipient is the owner of the document (createdBy),
// never "whoever triggered it", because extraction runs in the background without a user.
// documentID is a plain id (not an association) so deleting a document never conflicts with its notifications.
type NotificationType : String enum {
  ExtractionFinished;
  ExtractionFailed;
  DuplicateFound;
  ValidationFailed;   // reserved: written by the validation service (spec 03) once it exists
  SubmitSucceeded;
  SubmitFailed;
}

entity Notification : cuid {
  recipient    : String(255) not null;
  type         : NotificationType;
  documentID   : UUID;
  documentName : String(255);
  message      : String(300);      // document name + short reason only, never field values
  isRead       : Boolean default false;
  createdAt    : Timestamp @cds.on.insert: $now;
}
