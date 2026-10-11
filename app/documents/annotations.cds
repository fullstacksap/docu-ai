using DocumentService as service from '../../srv/document-service';

annotate service.Documents with @(
  UI.LineItem: [
    { Value: fileName,  Label: 'File' },
    { Value: status,    Label: 'Status' },
    { Value: source,    Label: 'Source' },
    { Value: createdAt, Label: 'Uploaded' }
  ]
);

annotate service.Documents with @(
  UI.HeaderInfo: {
    TypeName: 'Document',
    TypeNamePlural: 'Documents',
    Title: { Value: fileName }
  },
  UI.FieldGroup #General: {
    Data: [
      { Value: fileName },
      { Value: status },
      { Value: source },
      { Value: mimeType },
      { Value: fileSize },
      { Value: errorText }
    ]
  },
  UI.Facets: [
    { $Type: 'UI.ReferenceFacet', Label: 'General',          Target: '@UI.FieldGroup#General' },
    { $Type: 'UI.ReferenceFacet', Label: 'Extracted Fields', Target: 'fields/@UI.LineItem' }
  ]
);

annotate service.ExtractedFields with @(
  UI.LineItem: [
    { Value: label,          Label: 'Field' },
    { Value: extractedValue, Label: 'Extracted' },
    { Value: value,          Label: 'Corrected' },
    { Value: confidence,     Label: 'Confidence' },
    { Value: page,           Label: 'Page' }
  ]
);