using ReviewService as service from '../../srv/review-service';

// The Fiori elements app (app/documents): List Report + Object Page.
// Create, edit and correcting fields stay on the existing screens for now (upload dialog, review screen), so those
// buttons are hidden here with @UI.*Hidden. @Capabilities is NOT used for that: CAP enforces it, and uploads need POST.

annotate service.Documents with @(
  UI.CreateHidden : true,
  UI.UpdateHidden : true,
  UI.DeleteHidden : submitted,

  UI.HeaderInfo : {
    TypeName       : 'Document',
    TypeNamePlural : 'Documents',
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

  UI.DataPoint #Stage : { Value : stage, Title : 'Stage', Criticality : stageCriticality },
  UI.HeaderFacets : [ { $Type : 'UI.ReferenceFacet', Target : '@UI.DataPoint#Stage' } ],

  // shown as buttons in the Object Page header
  UI.Identification : [
    { $Type : 'UI.DataFieldForAction', Action : 'ReviewService.extract',  Label : 'Extract' },
    { $Type : 'UI.DataFieldForAction', Action : 'ReviewService.setType',  Label : 'Set Type' },
    { $Type : 'UI.DataFieldForAction', Action : 'ReviewService.validate', Label : 'Validate' },
    { $Type : 'UI.DataFieldForAction', Action : 'ReviewService.submit',   Label : 'Submit' }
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
    { $Type : 'UI.ReferenceFacet', ID : 'General', Label : 'General',          Target : '@UI.FieldGroup#General' },
    { $Type : 'UI.ReferenceFacet', ID : 'Sap',     Label : 'SAP',              Target : '@UI.FieldGroup#Sap' },
    { $Type : 'UI.ReferenceFacet', ID : 'Fields',  Label : 'Extracted fields', Target : 'fields/@UI.LineItem' }
  ]
);

annotate service.Documents with {
  fileName            @title : 'File';
  docType             @title : 'Type'  @Common.ValueListWithFixedValues @Common.ValueList : {
    CollectionPath : 'DocTypeValues',
    Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : docType, ValueListProperty : 'code' },
                       { $Type : 'Common.ValueListParameterDisplayOnly', ValueListProperty : 'name' } ]
  };
  status              @title : 'Status' @Common.ValueListWithFixedValues @Common.ValueList : {
    CollectionPath : 'StatusValues',
    Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : status, ValueListProperty : 'code' } ]
  };
  stage               @title : 'Stage' @Common.ValueListWithFixedValues @Common.ValueList : {
    CollectionPath : 'StageValues',
    Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : stage, ValueListProperty : 'code' },
                       { $Type : 'Common.ValueListParameterDisplayOnly', ValueListProperty : 'name' } ]
  };
  stageCriticality    @UI.Hidden;
  folder              @title : 'Folder';
  supplierName        @title : 'Supplier / Customer';
  purchaseOrderNumber @title : 'Purchase Order';
  sapSupplier         @title : 'SAP Partner';
  sapSupplierName     @title : 'SAP Partner Name';
  flaggedCount        @title : 'Flagged';
  fieldCount          @title : 'Fields';
  pageCount           @title : 'Pages';
  errorText           @title : 'Problem';
  validationStatus    @title : 'Validation';
  validatedAt         @title : 'Validated At';
  submittedRef        @title : 'SAP Reference';
  submittedAt         @title : 'Submitted At';
  createdBy           @title : 'Created By';
  createdAt           @title : 'Created At';
};

// What can be pressed when, and what to refresh afterwards. The handlers still check everything again.
annotate service.Documents with actions {
  extract  @Core.OperationAvailable : { $edmJson : { $Not : { $Path : 'in/submitted' } } };
  setType  @Core.OperationAvailable : { $edmJson : { $Not : { $Path : 'in/submitted' } } }
           ( docType @title : 'Type' @Common.ValueListWithFixedValues @Common.ValueList : {
               CollectionPath : 'DocTypeValues',
               Parameters     : [ { $Type : 'Common.ValueListParameterInOut', LocalDataProperty : docType, ValueListProperty : 'code' },
                                  { $Type : 'Common.ValueListParameterDisplayOnly', ValueListProperty : 'name' } ]
             } );
  // target is decided on the server (pickTarget), so nobody is asked for it
  validate @Core.OperationAvailable : { $edmJson : { $Not : { $Path : 'in/submitted' } } }
           @Common.SideEffects : { TargetProperties : [ 'in/validationStatus', 'in/validatedAt', 'in/stage', 'in/stageCriticality' ] }
           ( target @UI.Hidden );
  submit   @Core.OperationAvailable : { $edmJson : { $Not : { $Path : 'in/submitted' } } }
           ( target @UI.Hidden );
};

annotate service.DocTypeValues with { code @title : 'Code'; name @title : 'Type'; };
annotate service.StatusValues  with { code @title : 'Status'; };
annotate service.StageValues   with { code @title : 'Code'; name @title : 'Stage'; };

annotate service.ExtractedFields with @(
  UI.LineItem : [
    { Value : lineNo }, { Value : label }, { Value : value }, { Value : extractedValue },
    { Value : confidence }, { Value : reviewed }, { Value : page }
  ]
);
annotate service.ExtractedFields with {
  lineNo         @title : 'Line';
  label          @title : 'Field';
  value          @title : 'Value';
  extractedValue @title : 'Extracted';
  confidence     @title : 'Confidence';
  reviewed       @title : 'Reviewed';
  page           @title : 'Page';
};
