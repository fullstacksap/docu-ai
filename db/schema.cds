namespace docx;

using { cuid, managed } from '@sap/cds/common';

type DocStatus : String enum {
  Uploaded;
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
  docType       : String(30) default 'invoice';
  folder        : String(100) default 'Unfiled';   // grouping shown in the UI
  // filled from the DOX job
  doxJobId      : String(60);
  schemaName    : String(100);
  schemaVersion : String(10);
  pageCount     : Integer;
  // copied from the extracted header fields (senderName, purchaseOrderNumber) so search and Ask AI can query them directly
  supplierName        : String(500);
  purchaseOrderNumber : String(50);
  // result of the last validation (srv/lib/validate.js). validationStatus null = not validated yet
  validationStatus    : String(10);    // Valid | Invalid
  validationTarget    : String(10);    // Grow | RISE: validation depends on the target system
  validationIssues    : LargeString;   // JSON: [{ field, severity, code, message, source }]
  payloadHash         : String(64);    // hash of the payload that was validated; submit sends exactly that payload
  validatedAt         : Timestamp;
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
