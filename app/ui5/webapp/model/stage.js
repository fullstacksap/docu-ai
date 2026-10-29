/**
 * The one place that decides which stage a document is in.
 *
 * A stage is never stored. It is derived from three facts about a document:
 *   submitted     - has it been sent to Grow / RISE
 *   fieldCount    - how many fields extraction produced
 *   flaggedCount  - how many fields are still flagged (low confidence and not yet confirmed)
 *
 * First match wins:
 *   submitted                -> Submitted
 *   status Failed            -> Failed        (not part of the four-step pipeline)
 *   status Duplicate         -> Duplicate     (same file as an earlier upload; not part of the pipeline)
 *   status Extracting        -> Extracting    (running now; not part of the pipeline)
 *   fieldCount == 0          -> Extracted     (nothing to review yet: just uploaded, or extracted with no fields)
 *   flaggedCount > 0         -> Needs review
 *   otherwise                -> Ready
 *
 * The server decides the stage (Documents.stage in srv/review-service.cds) and the list only displays it.
 * keyOf below is the fallback for a service that does not send it (mock mode); keep the two identical.
 */
sap.ui.define([], function () {
  "use strict";

  const STAGES = [
    { key: "extracted", text: "Extracted", state: "Information", bar: "None", icon: "sap-icon://document-text" },
    { key: "review", text: "Needs review", state: "Warning", bar: "Warning", icon: "sap-icon://alert" },
    { key: "ready", text: "Ready", state: "Success", bar: "Success", icon: "sap-icon://accept" },
    { key: "submitted", text: "Submitted", state: "None", bar: "Success", icon: "sap-icon://paper-plane" }
  ];

  // Not steps of the pipeline (Home and the review stepper only show STAGES), but a document can be in one of
  // them, so the list and the filter know them. ALL = both lists.
  const OTHER = [
    { key: "extracting", text: "Extracting", state: "Information", bar: "None", icon: "sap-icon://synchronize" },
    { key: "failed", text: "Failed", state: "Error", bar: "Error", icon: "sap-icon://error" },
    { key: "duplicate", text: "Duplicate", state: "Warning", bar: "None", icon: "sap-icon://duplicate" },
    { key: "needstype", text: "Needs type", state: "Warning", bar: "Warning", icon: "sap-icon://question-mark" }
  ];
  const ALL = STAGES.concat(OTHER);

  const BY_KEY = {};
  ALL.forEach((s) => { BY_KEY[s.key] = s; });

  // For a service that does not expose field counts yet: map a free-text status to a stage.
  const FROM_STATUS = {
    submitted: "submitted", done: "submitted",
    ready: "ready", approved: "ready", reviewed: "ready",
    needsreview: "review", needsattention: "review", inreview: "review", review: "review",
    extracted: "extracted", new: "extracted", pending: "extracted", uploaded: "extracted",
    processing: "extracting", extracting: "extracting", failed: "failed", duplicate: "duplicate", needstype: "needstype"
  };

  return {
    STAGES: STAGES,
    OTHER: OTHER,
    ALL: ALL,
    byKey: (key) => BY_KEY[key] || null,

    keyOf: function (c) {
      if (c.submitted) { return "submitted"; }
      const run = String(c.status || "").toLowerCase();
      if (run === "failed" || run === "duplicate" || run === "extracting") { return run; }
      if (run === "needs type") { return "needstype"; }
      if (!c.fieldCount) { return "extracted"; }
      if (c.flaggedCount > 0) { return "review"; }
      return "ready";
    },

    keyFromStatus: function (status) {
      return FROM_STATUS[String(status || "").toLowerCase().replace(/[\s_-]/g, "")] || "extracted";
    },

    /** Share of fields resolved (confirmed, or confident enough not to need it), 0..100, or null with no fields. */
    resolvedPercent: function (c) {
      if (!c.fieldCount) { return null; }
      const open = Math.min(c.flaggedCount || 0, c.fieldCount);
      return Math.round(((c.fieldCount - open) / c.fieldCount) * 100);
    }
  };
});
