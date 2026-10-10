using { docx } from '../db/schema';

service DocumentService @(path: '/odata/v4/documents') {

  @odata.draft.enabled
  entity Documents as projection on docx.Documents;

  entity ExtractedFields as projection on docx.ExtractedFields;
}

annotate DocumentService.Documents with {
  status    @readonly;
  errorText @readonly;
  fileHash  @readonly;
  source    @readonly;
};