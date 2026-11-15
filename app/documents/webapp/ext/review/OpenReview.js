sap.ui.define([], function () {
  'use strict'
  // The review screen (PDF next to the fields) stays in the existing app until it becomes a custom page here.
  // Relative, so it keeps working behind the approuter and locally.
  return {
    open: function () {
      var id = this.getBindingContext().getProperty('ID')
      window.location.assign('../../ui5/webapp/index.html#/review/' + encodeURIComponent(id))
    }
  }
})
