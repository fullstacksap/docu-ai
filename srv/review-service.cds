using { docx } from '../db/schema';

/**
 * Service for the UI5 app (app/ui5). The path and the names below are what
 * app/ui5/webapp/model/api.js (CONFIG) expects.
 */
service ReviewService @(path: '/odata/v4/review', requires: ['user', 'admin']) {

  entity Documents as select from docx.Documents as d {
    *,
    // Counts for the stage bar and "% resolved". What "flagged" means (and the 0.85 threshold) is defined
    // once, in the DocumentCounts view in db/schema.cds. Nothing about it is repeated here.
    (select c.fieldCount   from docx.DocumentCounts as c where c.ID = d.ID) as fieldCount   : Integer,
    (select c.flaggedCount from docx.DocumentCounts as c where c.ID = d.ID) as flaggedCount : Integer,
    case when d.status = 'Submitted' then true else false end as submitted : Boolean,
    // The stage, first match wins. The UI only displays it (it never decides it).
    //   submitted -> failed / duplicate / extracting (by status) -> no header fields -> validation failed or any flagged field -> ready
    // A document whose last validation failed is never "ready": submit would refuse it (srv/review-service.js).
    case when d.status = 'Submitted' then 'submitted'
         when d.status = 'Failed'     then 'failed'
         when d.status = 'Duplicate'  then 'duplicate'
         when d.status = 'Extracting' then 'extracting'
         when d.status = 'Needs type' then 'needstype'   // waits for a person to choose the type (classifier unsure, or a scan)
         when (select c.fieldCount   from docx.DocumentCounts as c where c.ID = d.ID) = 0 then 'extracted'
         when d.validationStatus = 'Invalid' then 'review'
         when (select c.flaggedCount from docx.DocumentCounts as c where c.ID = d.ID) > 0 then 'review'
         else 'ready'
    end as stage : String(10),
    // for the Fiori app, set in srv/handlers/fiori.js: the colour of the stage, and readable names for the codes
    virtual stageCriticality : Integer,
    virtual stageName        : String(30),
    virtual docTypeName      : String(60)
  } actions {
    action extract() returns Documents;
    // target (Grow | RISE) is sent by the UI; routing by target is still to do (see s4.js)
    // target is ignored: the deployment decides (pickTarget). Kept so older UIs still work.
    action submit(target : String) returns Documents;
    // Checks the SAVED fields against the target and stores the result on the document (srv/lib/validate.js).
    action validate(target : String) returns ValidationResult;
    action setType(docType : String) returns Documents;
    // SAP supplier of an invoice: what is matched now, and suggestions when nothing is (see srv/lib/s4-lookup.js)
    function supplierMatch() returns SupplierMatch;
    // a person picks the SAP supplier; the name on the invoice is remembered for the next one
    action setSupplier(supplier : String, name : String) returns Documents;
    // what became of the document in SAP, read live (srv/lib/s4-status.js); null when nothing was sent
    function sapStatus() returns SapStatus;
    /**
     * Checks this document against the SAP system of this deployment (the same check as validate), stores the result,
     * and starts the AI check when one is needed and switched on. Reads SAP; never creates, changes or posts
     * anything in SAP. Returns the same DocumentStatus as getDocumentStatus.
     */
    action checkDocument() returns DocumentStatus;
    /**
     * The status of this document: where it is, the result of the last SAP check with its problems, what the AI check
     * found or suggests, whether it can be submitted, and SAP's reference once it is. Read only: runs nothing, writes
     * nothing, asks SAP nothing. Never posts.
     */
    function getDocumentStatus() returns DocumentStatus;
    /**
     * A person applies the suggestion stored on this document (the AI check or the exact check), after it was checked
     * against SAP. fingerprint: aiCheck.fingerprint as shown; refused (409) when the document's values changed since.
     * The changes come from the stored suggestion, never from the caller. The document is checked again afterwards.
     * Never posts: submitting is a separate action.
     */
    action applyAgentProposal(fingerprint : String) returns DocumentStatus;
    /** A person declines the suggestion stored on this document. Changes nothing else. Never posts. */
    action dismissAgentProposal() returns DocumentStatus;
  };

  // The answer of checkDocument and getDocumentStatus (docs/agent-plan.md, section 6a). Always the same fields: null or
  // an empty list rather than a missing field, so an assistant can rely on it.
  //   check.result     Valid | Invalid | NotChecked
  //   aiCheck.status   null (on, never ran) | Running | Explained | Proposed | Applied | Dismissed | Failed |
  //                    Outdated (the fields changed after it) | Off (switched off, or no model of our own; see note)
  //   aiCheck.source   ai (the AI model alone) | rules (the exact check, no model: shown also when the AI is Off) | null
  //   aiCheck.ai       on an exact check (source rules): what the AI model added, as its own part with its own status,
  //                    explanations, suggestion (when the exact check had none) and lookups. null when the model added
  //                    nothing, and while the AI check is Off (then its suggestion cannot be applied either)
  //   aiCheck.fingerprint   the field values the result is about; applyAgentProposal takes exactly this
  //   aiCheck.steps    the SAP lookups it made, one sentence each, written by the program (never the model's text)
  //   aiCheck.decision who applied or dismissed the proposal, when, and what was applied
  //   submitNote       what Submit will do, from this deployment's submit mode (park | post); null when it cannot submit
  type DocumentCheck  { result : String; checkedAt : Timestamp; problems : many ValidationIssue; }
  type AiExplanation  { issueCode : String; text : String; }
  // kind setSupplier (field null; label "SAP supplier" / "SAP customer") | setField; from / to: the value before and after
  type AiChange       { kind : String; field : String; label : String; lineNo : Integer; ![from] : String; to : String; toName : String; }
  type AiProblem      { code : String; severity : String; message : String; }
  // remaining: what the SAP check would still say with the change applied (the dry run)
  type AiSuggestion   { summary : String; wouldPass : Boolean; reason : String; changes : many AiChange; remaining : many AiProblem; }
  type AiStep         { step : Integer; text : String; ok : Boolean; ms : Integer; }
  type AiDecision     { action : String; byName : String; at : Timestamp; changes : many AiChange; }
  // status: Explained | Proposed | Failed (note: why)
  type AiPart         { status : String; note : String; checkedAt : Timestamp; explanations : many AiExplanation; suggestion : AiSuggestion; steps : many AiStep; }
  type AiCheck        {
    status : String; note : String; checkedAt : Timestamp; source : String; fingerprint : String;
    explanations : many AiExplanation; suggestion : AiSuggestion; steps : many AiStep; decision : AiDecision;
    canApply : Boolean; canDismiss : Boolean; canCheckAgain : Boolean; ai : AiPart;
  }
  type DocumentStatus {
    documentId : UUID; fileName : String; docType : String; status : String; stage : String; target : String;
    check : DocumentCheck; aiCheck : AiCheck; readyToSubmit : Boolean; sapReference : String; submitNote : String;
  }

  // how: picked (on the review screen) | alias (picked before for this name) | exact | same-name | ambiguous | none | unavailable
  type SapStatusRow { label : String; value : String; link : String; }
  type SapLink      { text : String; url : String; }
  type SapStatus    { status : String; state : String; note : String; rows : many SapStatusRow; links : many SapLink; }
  type SupplierHit   { supplier : String; name : String; score : Double; blocked : Boolean; }
  type SupplierMatch { supplier : String; name : String; how : String; message : String; hits : many SupplierHit; }
  // the search box on the review screen: by name or SAP supplier number
  function searchSuppliers(query : String) returns many SupplierHit;
  // the same for customers (purchase orders and payment advices); `supplier` in the result is the customer number
  function searchCustomers(query : String) returns many SupplierHit;

  // What the upload screen accepts: the file types Document AI reads (from its /capabilities when it says) and the size limit.
  type UploadTypes { mimeTypes : many String; maxMb : Integer; source : String; }
  function uploadTypes() returns UploadTypes;

  // Fixed value lists for the filters of the Fiori app (srv/handlers/fiori.js). No table behind them.
  @cds.persistence.skip @readonly entity DocTypeValues { key code : String(30); name : String(60); }
  @cds.persistence.skip @readonly entity StatusValues  { key code : String(20); }
  @cds.persistence.skip @readonly entity StageValues   { key code : String(10); name : String(30); }

  // History on the review screen. Written by the server only.
  entity History as projection on docx.DocumentHistory;

  // The answer the UI reads (app/ui5/webapp/model/api.js validate()). status is VALID or INVALID.
  type ValidationIssue  { field : String; severity : String; code : String; message : String; source : String; }
  type ValidationResult { status : String; errors : many ValidationIssue; payloadHash : String; }

  // The UI may read fields and save a corrected value (+ reviewed flag), nothing else (see review-service.js).
  entity ExtractedFields as projection on docx.ExtractedFields;

  // The bell. Read-only for the UI; the only changes are the two actions below.
  entity Notifications as projection on docx.Notification actions {
    action markRead();
  };
  action markAllRead() returns Integer;   // how many were unread

  // Settings the UI shows but cannot change. The threshold is decided on the server (srv/lib/config.js).
  // target: the SAP system this deployment sends to (Grow or RISE), decided on the server (srv/review-service.js pickTarget)
  // sapLinks: "Open in Grow" link templates ({number} {year} {companyCode}); null when the launchpad address is unknown
  type SapLinks { invoice : String; salesOrder : String; billing : String; journalEntry : String; }
  // askModel: an AI model is configured for Ask AI (srv/lib/ask.js tier 2). false = the rules alone answer, and the screens
  // offer only questions the rules understand (app/ui5/webapp/model/askSuggest.js).
  type Config { confidenceThreshold : Double; target : String; sapLinks : SapLinks; askModel : Boolean; }
  function config() returns Config;

  // The logged-in user, for the greeting on Home. name = first name ('' when unknown).
  type Me { id : String; name : String; fullName : String; }
  function me() returns Me;
    // Read-only copy of the DOX schema list into docx.Schemas. Admin only. Uses no extraction attempt.
  type SchemaSyncResult { fetched : Integer; upserted : Integer; custom : Integer; note : String; }
  @requires: 'admin'
  function syncSchemas() returns SchemaSyncResult;

  // "Check SAP connection" on the Settings screen. Admin only. Reads $metadata, changes nothing in SAP (srv/lib/sap-check.js).
  type SapCheckLine { target : String; ok : Boolean; text : String; }
  @requires: 'admin'
  function checkSap() returns many SapCheckLine;

  // Ask AI: the AI reads documents through read-only tools, as the logged-in user (srv/lib/ask.js).
  // history is a JSON string: [{ "role": "user" | "assistant", "content": "..." }]
  type Citation  { documentId : UUID; label : String; }
  // A document the answer wants to show as a card (id, file name, status, a few facts). Built from tool results, never from model text.
  type AskCard   { documentId : UUID; fileName : String; status : String; uploaded : String; supplier : String; amount : String; }
  // A button the AI proposes (srv/lib/ask-tools.js proposeAction). Nothing happens until the user clicks and confirms;
  // the click calls the normal action (submit / validate / DELETE), which checks everything again.
  type AskAction { action : String; documentId : UUID; fileName : String; status : String; note : String; }
  // error = true: the AI could not answer and `answer` says why (sent as an answer, not a 5xx, so the reason is not hidden)
  // source: 'rules' = answered by the fixed rules (srv/lib/ask-rules.js), 'ai' = by the AI model
  // intent and facts: only on an answer the rules understood (null otherwise). What was asked for, so the screen can
  // suggest the next full question from data, not by reading the answer text (app/ui5/webapp/model/askSuggest.js).
  // intent: 'amount' | 'groups' | 'count' | 'list'. facts: the filters as understood (supplier as the question spells it,
  // period as a phrase such as 'this week'), the grouping and the calculation, and topSupplier: the first supplier of a
  // ranking by supplier, only when the rules can read that name back in a question.
  type AskFacts  { status : String; period : String; supplier : String; group : String; op : String; field : String; topSupplier : String; }
  type AskResult { answer : String; citations : many Citation; cards : many AskCard; actions : many AskAction; error : Boolean; source : String; intent : String; facts : AskFacts; }
  action ask(question : String(2000), history : LargeString) returns AskResult;
}

annotate ReviewService.Documents with {
    suggestedType      @readonly;
  classifyConfidence @readonly;
  classifyMethod     @readonly;
  typeChosen         @readonly;
  stage         @readonly;
  status        @readonly;
  errorText     @readonly;
  extractAttempts @readonly;
  fileHash      @readonly;
  duplicateOf   @readonly;
  fileSize      @readonly;
  source        @readonly;
  doxJobId      @readonly;
  pageCount     @readonly;
  submittedRef  @readonly;
  submittedAt   @readonly;
  supplierName        @readonly;
  purchaseOrderNumber @readonly;
  sapSupplier         @readonly;   // changed only through setSupplier
  sapSupplierName     @readonly;
  sapPaymentRef       @readonly;   // set by submit only
  validationStatus    @readonly;
  validationTarget    @readonly;
  validationIssues    @readonly;
  payloadHash         @readonly;
  validatedAt         @readonly;
  agentStatus         @readonly;   // written by the server only (the checking agent)
  agentResult         @readonly;
  agentAt             @readonly;
};

annotate ReviewService.Documents with {
  schemaName    @Core.Immutable;   // may be set when the document is created, never changed afterwards
  schemaVersion @Core.Immutable;
};

annotate ReviewService.ExtractedFields with {
  lineNo         @readonly;
  category       @readonly;
  name           @readonly;
  label          @readonly;
  type           @readonly;
  extractedValue @readonly;
  confidence     @readonly;
  page           @readonly;
  x @readonly; y @readonly; w @readonly; h @readonly;
};

// ---- who can see what -------------------------------------------------------------------------
// Everyone in the deployment can read, edit and delete every document (read/edit decided 23 Oct, delete 27 Oct).
// Submitted documents (and ones still extracting) stay locked by the handlers in review-service.js.
// Background work (extraction) runs as a privileged user inside the service, so it is not affected.
// New documents: any logged-in user may create one; createdBy is filled in by the framework.
annotate ReviewService.Documents with @restrict: [
  { grant: ['CREATE', 'READ', 'UPDATE', 'DELETE', 'extract', 'submit', 'validate', 'setType', 'supplierMatch', 'setSupplier', 'sapStatus', 'checkDocument', 'getDocumentStatus', 'applyAgentProposal', 'dismissAgentProposal'], to: 'user' },
  { grant: '*', to: 'admin' }
];

// Fields follow their document. They can be read and corrected, never created or deleted by the UI.
annotate ReviewService.ExtractedFields with @restrict: [
  { grant: ['READ', 'UPDATE'], to: 'user' },
  { grant: '*', to: 'admin' }
];

// History: everyone who can see documents can read it; nobody writes it from the outside.
annotate ReviewService.History with @readonly @restrict: [
  { grant: 'READ', to: ['user', 'admin'] }
];

// Notifications are private: everyone, admins included, sees only their own.
annotate ReviewService.Notifications with @readonly @restrict: [
  { grant: ['READ', 'markRead'], to: ['user', 'admin'], where: 'recipient = $user' }
];