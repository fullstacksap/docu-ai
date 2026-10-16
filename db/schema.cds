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
  content       : LargeBinary
                  @Core.MediaType                  : mimeType
                  @Core.ContentDisposition.Filename: fileName
                  @Core.ContentDisposition.Type    : 'inline';   // show in the browser/viewer instead of downloading
  status        : DocStatus default #Uploaded;
  errorText     : String(500);
  source        : String(20) default 'Manual';   // Manual | Inbox
  docType       : String(30) default 'invoice';
  folder        : String(100) default 'Unfiled';   // grouping shown in the UI
  // filled from the DOX job
  doxJobId      : String(60);
  schemaName    : String(100);
  schemaVersion : String(10);
  pageCount     : Integer;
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
