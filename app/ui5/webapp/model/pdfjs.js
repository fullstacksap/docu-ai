/**
 * Loads PDF.js (vendored in lib/pdfjs) from the app's own folder.
 *
 * The app, not index.html, loads it: a launchpad (Work Zone) starts the component directly and never reads
 * index.html, so a <script> tag there would leave the review screen without a PDF viewer.
 */
sap.ui.define(["sap/ui/dom/includeScript"], function (includeScript) {
  "use strict";

  let loading = null;

  return {
    /** Resolves with pdfjsLib once it is loaded; safe to call many times. */
    ready: function () {
      if (!loading) {
        loading = (window.pdfjsLib
          ? Promise.resolve()
          : includeScript({ url: sap.ui.require.toUrl("doccap/ui5/lib/pdfjs/pdf.min.js"), id: "docai-pdfjs" })
        ).then(function () {
          if (!window.pdfjsLib) { throw new Error("PDF.js did not load (lib/pdfjs/pdf.min.js)"); }
          window.pdfjsLib.GlobalWorkerOptions.workerSrc = sap.ui.require.toUrl("doccap/ui5/lib/pdfjs/pdf.worker.min.js");
          return window.pdfjsLib;
        });
        loading.catch(function () { loading = null; });   // let the next call try again
      }
      return loading;
    }
  };
});
