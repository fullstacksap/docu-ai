using DocumentService as service from '../../srv/document-service';

// ---------- labels ---------------------------------------------------------------------------
annotate service.Documents with {
  fileName      @title: 'File name';
  mimeType      @title: 'File type';
  fileSize      @title: 'Size (bytes)';
  fileHash      @title: 'SHA-256';
  content       @title: 'PDF file';
  status        @title: 'Status';
  errorText     @title: 'Message';
  source        @title: 'Source';
  docType       @title: 'Document type';
  doxJobId      @title: 'DOX job';
  schemaName    @title: 'Schema';
  schemaVersion @title: 'Schema version';
  pageCount     @title: 'Pages';
  submittedRef  @title: 'SAP reference';
  submittedAt   @title: 'Submitted at';
};

annotate service.ExtractedFields with {
  lineNo         @title: 'Line';
  category       @title: 'Category';
  label          @title: 'Field';
  value          @title: 'Value';
  extractedValue @title: 'Extracted by DOX';
  confidence     @title: 'Confidence';
  page           @title: 'Page';
};

// ---------- list report ------------------------------------------------------------------------
annotate service.Documents with @(
  UI.HeaderInfo: {
    TypeName      : 'Document',
    TypeNamePlural: 'Documents',
    Title         : { Value: fileName },
    Description   : { Value: status }
  },

  UI.SelectionFields: [ status, source, docType, createdAt ],

  UI.LineItem: [
    { Value: fileName,     Label: 'Document' },
    { Value: status,       Criticality: statusCriticality, CriticalityRepresentation: #WithIcon },
    { Value: docType },
    { Value: source },
    { Value: createdAt,    Label: 'Uploaded' },
    { Value: submittedRef },
    { Value: errorText }
  ],

  UI.PresentationVariant: {
    SortOrder     : [{ Property: createdAt, Descending: true }],
    Visualizations: ['@UI.LineItem']
  }
);

// ---------- object page ------------------------------------------------------------------------
annotate service.Documents with @(
  // header buttons (only on saved documents, not on drafts)
  UI.Identification: [
    { $Type: 'UI.DataFieldForAction', Action: 'DocumentService.extract', Label: 'Extract again' },
    { $Type: 'UI.DataFieldForAction', Action: 'DocumentService.submit',  Label: 'Submit to SAP', Criticality: #Positive }
  ],

  UI.FieldGroup #General: {
    Data: [
      { Value: content },
      { Value: fileName },
      { Value: docType },
      { Value: status, Criticality: statusCriticality },
      { Value: errorText },
      { Value: source }
    ]
  },

  UI.FieldGroup #Extraction: {
    Data: [
      { Value: schemaName },
      { Value: schemaVersion },
      { Value: pageCount },
      { Value: doxJobId },
      { Value: fileSize },
      { Value: fileHash }
    ]
  },

  UI.FieldGroup #Submission: {
    Data: [
      { Value: submittedRef },
      { Value: submittedAt }
    ]
  },

  UI.Facets: [
    { $Type: 'UI.ReferenceFacet', ID: 'GeneralFacet',    Label: 'General',            Target: '@UI.FieldGroup#General' },
    // the PDF viewer is a custom section, added in manifest.json (anchor: GeneralFacet)
    { $Type: 'UI.ReferenceFacet', ID: 'FieldsFacet',     Label: 'Extracted fields',   Target: 'fields/@UI.PresentationVariant#byLine' },
    { $Type: 'UI.ReferenceFacet', ID: 'ExtractionFacet', Label: 'Extraction details', Target: '@UI.FieldGroup#Extraction' },
    { $Type: 'UI.ReferenceFacet', ID: 'SubmissionFacet', Label: 'Submission',         Target: '@UI.FieldGroup#Submission' }
  ]
);

// ---------- fields table (header fields = line 0, then line items) -----------------------------
annotate service.ExtractedFields with @(
  UI.PresentationVariant #byLine: {
    SortOrder     : [{ Property: lineNo }, { Property: category }, { Property: label }],
    Visualizations: ['@UI.LineItem']
  },

  UI.LineItem: [
    { Value: lineNo,         Label: 'Line' },
    { Value: category },
    { Value: label },
    { Value: value },
    { Value: extractedValue },
    { Value: confidence,     Criticality: confidenceCriticality, CriticalityRepresentation: #WithIcon },
    { Value: page }
  ]
);
