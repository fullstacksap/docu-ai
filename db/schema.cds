namespace docx;

using { cuid, managed } from '@sap/cds/common';

type DocStatus : String enum {
  Uploaded;
  Extracting;
  Extracted;
  Reviewed;
  Submitted;
  Failed;
}

entity Documents : cuid, managed {
  fileName  : String(255);
  mimeType  : String(100);
  fileSize  : Integer;
  fileHash  : String(64);
  content   : LargeBinary
              @Core.MediaType                  : mimeType
              @Core.ContentDisposition.Filename: fileName;
  status    : DocStatus default #Uploaded;
  errorText : String(500);
  source    : String(20) default 'Manual';   // Manual | Inbox
  fields    : Composition of many ExtractedFields on fields.document = $self;
}

entity ExtractedFields : cuid {
  document       : Association to Documents;
  name           : String(60);     // technical key, e.g. invoiceNumber
  label          : String(100);    // display label
  extractedValue : String(500);    // what the extractor returned (never edited)
  value          : String(500);    // final value after user correction
  confidence     : Decimal(5,4);
  page           : Integer;
  x              : Decimal(9,6);   // position of the value on the page,
  y              : Decimal(9,6);   // used later to highlight it in WebViewer
  w              : Decimal(9,6);
  h              : Decimal(9,6);
}