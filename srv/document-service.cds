using { docx } from '../db/schema';

service DocumentService @(path: '/odata/v4/documents', requires: 'authenticated-user') {

  @odata.draft.enabled
  entity Documents as projection on docx.Documents {
    *,
    case status
      when 'Extracted' then 2
      when 'Reviewed'  then 3
      when 'Submitted' then 3
      when 'Duplicate' then 2
      when 'Failed'    then 1
      else 0
    end as statusCriticality : Integer @title: 'Status criticality'
  } actions {
    @Common.SideEffects: { TargetProperties: ['status', 'errorText'], TargetEntities: ['fields'] }
    action extract() returns Documents;

    @Common.SideEffects: { TargetProperties: ['status', 'submittedRef', 'submittedAt', 'errorText'] }
    action submit() returns Documents;
  };

  entity ExtractedFields as projection on docx.ExtractedFields {
    *,
    case
      when confidence is null then 0
      when confidence < 0.51  then 1
      when confidence < 0.80  then 2
      else 3
    end as confidenceCriticality : Integer @title: 'Confidence criticality'
  };
}

annotate DocumentService.Documents with {
  status        @readonly;
  errorText     @readonly;
  fileHash      @readonly;
  source        @readonly;
  doxJobId      @readonly;
  schemaName    @readonly;
  schemaVersion @readonly;
  pageCount     @readonly;
  submittedRef  @readonly;
  submittedAt   @readonly;
};

annotate DocumentService.ExtractedFields with {
  extractedValue @readonly;
  confidence     @readonly;
  label          @readonly;
  category       @readonly;
  name           @readonly;
};
