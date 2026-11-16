sap.ui.define([], function () {
  'use strict'
  // The review screen (PDF next to the fields) stays in the Document AI app (app/ui5) until it becomes a custom page here.
  // Where that app is depends on who serves this one:
  //   launchpad (Work Zone)        navigation intent DocumentExtraction-review
  //   HTML5 repository, approuter  /doccapdocuments/  ->  /doccapui5/index.html
  //   CAP itself (local, fallback) /documents/webapp/ ->  /ui5/webapp/index.html
  function navigationService () {
    var container = sap.ushell && sap.ushell.Container
    if (!container || !container.getServiceAsync) { return Promise.resolve(null) }
    return container.getServiceAsync('CrossApplicationNavigation').catch(function () { return null })
  }

  function standaloneUrl (id) {
    var here = new URL(sap.ui.require.toUrl('doccap/documents') + '/', document.baseURI)
    var other = /\/webapp\/$/.test(here.pathname) ? '../../ui5/webapp/index.html' : '../doccapui5/index.html'
    return new URL(other, here).href + '#/review/' + encodeURIComponent(id)
  }

  return {
    standaloneUrl: standaloneUrl,
    open: function () {
      var id = this.getBindingContext().getProperty('ID')
      return navigationService().then(function (navigation) {
        if (navigation) {
          return navigation.toExternal({
            target: { semanticObject: 'DocumentExtraction', action: 'review' },
            appSpecificRoute: 'review/' + encodeURIComponent(id)
          })
        }
        window.location.assign(standaloneUrl(id))
      })
    }
  }
})
