sap.ui.define(['sap/fe/core/AppComponent', 'docx/documents/ext/controller/Viewer'], function (AppComponent, Viewer) {
  'use strict'
  return AppComponent.extend('docx.documents.Component', {
    metadata: { manifest: 'json' },

    init: function () {
      AppComponent.prototype.init.apply(this, arguments)
      // Start the preview watcher here: it does not depend on a Fiori event firing.
      Viewer.onRendered({ getSource: () => ({ getModel: () => this.getModel() }) })
    }
  })
})