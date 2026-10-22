1. Core Architecture & Global Rules
Document Types: Supported types are invoice, purchaseOrder, paymentAdvice. Custom schemas are handled via deployment overrides, not per upload.

No Live DOX Calls: All lanes must use mock data and test fixtures only. Live DOX integration is restricted to the final integrator verification phase.

Integrator-Only Files: package.json, deploy.yml, CONTRACT.md, and mta.yaml are strictly managed by the integrator. Individual lanes must not edit these files; instead, list any required dependencies or test scripts in your hand-over note.

Branch Conventions: Work must be isolated in feature branches:

AI 1: ai1/backend

AI 2: ai2/ui

AI 3: ai3/classify

Hand-Over Note Requirement: Every lane's final output must include a short hand-over note listing:

Files changed

Tests run (with results)

Dependencies needed (for integrator to add to package.json)

Anything unverified or requiring special attention

2. Classification & Schema Resolution
Classifier Interface: Located at srv/lib/classify.js. Exports classify(pdfBuffer) returning { docType | null, confidence: 0..1, method: 'rules' | 'llm' | 'none', reason? }.

Confidence Threshold: Accept classification at a confidence of 0.8 or higher (inclusive). Scores below 0.8, or documents with no extractable text layer, route to the Needs type status.

Feature Flag (CLASSIFY_ENABLED): Defaults to false. While off, runExtraction skips the classifier and treats all incoming documents as invoice (preserving legacy behavior). AI 3 will flip this default to true once the real classifier merges.

Schema Resolution: resolveSchema(docType) returns { schemaName, schemaVersion }. It maps to the default SAP schema for the given type unless overridden by environment variables (e.g., DOX_SCHEMA_INVOICE).

3. Data Model & Status Handling
New Columns: suggestedType, classifyConfidence, and classifyMethod added to the Documents entity. Existing fields (docType, schemaName, schemaVersion) record what was actually utilized for extraction.

Status Definition: Needs type is a distinct pending status assigned when classification confidence falls below 0.8 or text extraction fails. It sits outside the standard processing stages (Extracted, Needs review, Ready, Submitted) until a type is explicitly assigned.

4. Actions & Guardrails (setType)
setType(ID, docType) Action:

Explicitly sets or overrides the document type.

Clears previously extracted header/line fields and re-runs extraction.

Guards: Rejected if the document status is already Submitted.

Cost Warning: Because re-extraction consumes a DOX attempt, the UI must require explicit user confirmation before execution.

5. UI & Formatting Rules
Confidence Display: The raw contract score is on a 0..1 scale, but the UI must format and display it as a percentage (e.g., 85%).

Extract Dialog: The Extract dialog contains no type or schema selectors; upload supports file or folder only.