using ReviewService as service from '../../srv/review-service';

// The Fiori elements app (app/documents): List Report + Object Page.
// Create, edit and correcting fields stay on the existing screens for now (upload dialog, review screen), so those
// buttons are hidden here with @UI.*Hidden. @Capabilities is NOT used for that: CAP enforces it, and uploads need POST.

annotate service.Documents with @(
  UI.CreateHidden : true,
  UI.UpdateHidden : true,
  UI.DeleteHidden : submitted,

  UI.HeaderInfo : {
    TypeName       : '{i18n>Document}',
    TypeNamePlural : '{i18n>Documents}',
    Title          : { Value : fileName },
    Description    : { Value : docType }
  },

  UI.SelectionFields : [ stage, status, docType, folder, createdBy ],

  UI.PresentationVariant : {
    SortOrder      : [ { Property : createdAt, Descending : true } ],
    Visualizations : [ '@UI.LineItem' ]
  },

  UI.LineItem : [
    { Value : fileName },
    { Value : docType },
    { Value : supplierName },
    { Value : stage, Criticality : stageCriticality },
    { Value : status },
    { Value : flaggedCount },
    { Value : fieldCount },
    { Value : submittedRef },
    { Value : createdBy },
    { Value : createdAt }
  ],

  UI.DataPoint #Stage : { Value : stage, Title : '{i18n>Stage}', Criticality : stageCriticality },
  UI.HeaderFacets : [ { $Type : 'UI.ReferenceFacet', Target : '@UI.DataPoint#Stage' } ],

  // shown as buttons in the Object Page header
  UI.Identification : [
    { $Type : 'UI.DataFieldForAction', Action : 'ReviewService.extract', Label : '{i18n>Extract}' },
    { $Type : 'UI.DataFieldForAction', Action : 'ReviewService.setType', Label : '{i18n>SetType}' }
    // Validate and Submit are custom buttons (manifest.json, ext/actions): they have a parameter nobody should be asked for
  ],

  UI.FieldGroup #General : { Data : [
    { Value : fileName }, { Value : docType }, { Value : folder }, { Value : status }, { Value : errorText },
    { Value : pageCount }, { Value : createdBy }, { Value : createdAt }
  ] },
  UI.FieldGroup #Sap : { Data : [
    { Value : supplierName }, { Value : purchaseOrderNumber }, { Value : sapSupplier }, { Value : sapSupplierName },
    { Value : validationStatus }, { Value : validatedAt }, { Value : submittedRef }, { Value : submittedAt }
  ] },
  UI.Facets : [
    { $Type : 'UI.ReferenceFacet', ID : 'General', Label : '{i18n>General}',          Target : '@UI.FieldGroup#General' },
    { $Type : 'UI.ReferenceFacet', ID : 'Sap',     Label : '{i18n>Sap}',              Target : '@UI.FieldGroup#Sap' },
    { $Type : 'UI.ReferenceFacet', ID : 'Fields',  Label : '{i18n>ExtractedFields}', Target : 'fields/@UI.LineItem' }
  ]
);

annotate service.Documents with {
  fileName            @title : '{i18n>File}';
  docType             @title : '{i18n>Type}'  @Common.Text : { $value : docTypeName, ![@UI.TextArrangement] : #TextOnly }  @Common.ValueListWithFixedValues @Common.ValueList : {
    CollectionPath : 'DocTypeValues',
    Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : docType, ValueListProperty : 'code' },
                       { $Type : 'Common.ValueListParameterDisplayOnly', ValueListProperty : 'name' } ]
  };
  status              @title : '{i18n>Status}' @Common.ValueListWithFixedValues @Common.ValueList : {
    CollectionPath : 'StatusValues',
    Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : status, ValueListProperty : 'code' } ]
  };
  stage               @title : '{i18n>Stage}' @Common.Text : { $value : stageName, ![@UI.TextArrangement] : #TextOnly } @Common.ValueListWithFixedValues @Common.ValueList : {
    CollectionPath : 'StageValues',
    Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : stage, ValueListProperty : 'code' },
                       { $Type : 'Common.ValueListParameterDisplayOnly', ValueListProperty : 'name' } ]
  };
  stageCriticality    @UI.Hidden;
  stageName           @UI.Hidden;
  docTypeName         @UI.Hidden;
  folder              @title : '{i18n>Folder}';
  supplierName        @title : '{i18n>SupplierCustomer}';
  purchaseOrderNumber @title : '{i18n>PurchaseOrder}';
  sapSupplier         @title : '{i18n>SapPartner}';
  sapSupplierName     @title : '{i18n>SapPartnerName}';
  flaggedCount        @title : '{i18n>Flagged}';
  fieldCount          @title : '{i18n>Fields}';
  pageCount           @title : '{i18n>Pages}';
  errorText           @title : '{i18n>Problem}';
  validationStatus    @title : '{i18n>Validation}';
  validatedAt         @title : '{i18n>ValidatedAt}';
  submittedRef        @title : '{i18n>SapReference}';
  submittedAt         @title : '{i18n>SubmittedAt}';
  createdBy           @title : '{i18n>CreatedBy}';
  createdAt           @title : '{i18n>CreatedAt}';
};

// What can be pressed when, and what to refresh afterwards. The handlers still check everything again.
annotate service.Documents with actions {
  extract  @Core.OperationAvailable : { $edmJson : { $Not : { $Path : 'in/submitted' } } };
  setType  @Core.OperationAvailable : { $edmJson : { $Not : { $Path : 'in/submitted' } } }
           ( docType @title : '{i18n>Type}' @Common.ValueListWithFixedValues @Common.ValueList : {
               CollectionPath : 'DocTypeValues',
               Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : docType, ValueListProperty : 'code' },
                                  { $Type : 'Common.ValueListParameterDisplayOnly', ValueListProperty : 'name' } ]
             } );
  validate @Common.SideEffects : { TargetProperties : [ 'in/validationStatus', 'in/validatedAt', 'in/stage', 'in/stageName', 'in/stageCriticality' ] };
};

annotate service.DocTypeValues with { code @title : '{i18n>Code}'; name @title : '{i18n>Type}'; };
annotate service.StatusValues  with { code @title : '{i18n>Status}'; };
annotate service.StageValues   with { code @title : '{i18n>Code}'; name @title : '{i18n>Stage}'; };

annotate service.ExtractedFields with @(
  UI.LineItem : [
    { Value : lineNo }, { Value : label }, { Value : value }, { Value : extractedValue },
    { Value : confidence }, { Value : reviewed }, { Value : page }
  ]
);
annotate service.ExtractedFields with {
  lineNo         @title : '{i18n>Line}';
  label          @title : '{i18n>Field}';
  value          @title : '{i18n>Value}';
  extractedValue @title : '{i18n>Extracted}';
  confidence     @title : '{i18n>Confidence}';
  reviewed       @title : '{i18n>Reviewed}';
  page           @title : '{i18n>Page}';
};
