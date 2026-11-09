sap.ui.define(['sap/m/MessageBox'], function (MessageBox) {
  'use strict'
  // validate and submit have a "target" parameter that only older screens send (the server decides the target).
  // Called through the annotations, Fiori elements would show an empty dialog for it, so these buttons skip that dialog.
  function invoke (api, name, label) {
    return api.editFlow.invokeAction('ReviewService.' + name, {
      contexts: api.getBindingContext(),
      label: label,
      skipParameterDialog: true,
      parameterValues: [{ name: 'target', value: null }]
    })
  }
  const text = function (api, key, args) { return api.getModel('i18n').getResourceBundle().getText(key, args) }

  return {
    validate: function () { return invoke(this, 'validate', text(this, 'validate')) },

    // like the review screen: open fields can be sent, but only on purpose
    submit: async function () {
      const api = this
      const flagged = await api.getBindingContext().requestProperty('flaggedCount')
      const send = function () { return invoke(api, 'submit', text(api, 'submit')) }
      if (!flagged) { return send() }
      const anyway = text(api, 'submitAnyway')
      MessageBox.confirm(text(api, flagged === 1 ? 'submitOpenOne' : 'submitOpenMany', [flagged]), {
        title: text(api, 'submitOpenTitle'),
        actions: [anyway, MessageBox.Action.CANCEL],
        emphasizedAction: anyway,
        onClose: function (action) { if (action === anyway) { send() } }
      })
    }
  }
})
