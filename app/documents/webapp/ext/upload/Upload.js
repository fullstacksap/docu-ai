sap.ui.define([
  'sap/m/Dialog', 'sap/m/Button', 'sap/m/Table', 'sap/m/Column', 'sap/m/ColumnListItem', 'sap/m/Text', 'sap/m/Select',
  'sap/m/ObjectStatus', 'sap/m/MessageToast', 'sap/ui/core/Item', 'sap/ui/model/json/JSONModel'
], function (Dialog, Button, Table, Column, ColumnListItem, Text, Select, ObjectStatus, MessageToast, Item, JSONModel) {
  'use strict'
  // "Upload": several files, each with a type (Auto = the classifier decides). One file at a time, so a batch never
  // hits Document AI all at once. The server finds duplicates while it stores the file; a duplicate row is removed here.
  // The service sits next to the app's own files (data source "odata/v4/review/" in manifest.json), wherever the app
  // is served from: CAP locally, the approuter with the HTML5 repository, or Work Zone. Never an absolute "/odata".
  const SERVICE = sap.ui.require.toUrl('doccap/documents/odata/v4/review')
  const MIME_BY_EXT = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', tif: 'image/tiff', tiff: 'image/tiff' }
  const mimeOf = function (file) { return file.type || MIME_BY_EXT[file.name.split('.').pop().toLowerCase()] || 'application/octet-stream' }

  async function fetchToken () {
    const r = await fetch(SERVICE + '/', { headers: { 'X-CSRF-Token': 'Fetch' }, credentials: 'same-origin' })
    return r.headers.get('X-CSRF-Token') || ''
  }

  function caller (token) {
    return async function (method, path, body, headers) {
      const isJson = body && !(body instanceof Blob)
      const res = await fetch(SERVICE + path, {
        method: method,
        credentials: 'same-origin',
        headers: Object.assign({ Accept: 'application/json', 'X-CSRF-Token': token }, isJson ? { 'Content-Type': 'application/json' } : {}, headers),
        body: isJson ? JSON.stringify(body) : body
      })
      if (!res.ok) {
        let message = res.status + ' ' + res.statusText
        try { message = (await res.json()).error.message || message } catch (e) { /* not JSON */ }
        throw new Error(message)
      }
      return res.status === 204 ? null : res.json().catch(function () { return null })
    }
  }

  async function allowed () {
    try {
      const r = await (await fetch(SERVICE + '/uploadTypes()', { headers: { Accept: 'application/json' }, credentials: 'same-origin' })).json()
      if (r.mimeTypes && r.mimeTypes.length) { return { types: r.mimeTypes, maxMb: r.maxMb || 20 } }
    } catch (e) { /* the server checks again anyway */ }
    return { types: Object.values(MIME_BY_EXT), maxMb: 20 }
  }

  async function uploadOne (call, row) {
    const mime = mimeOf(row.file)
    const body = { fileName: row.name, mimeType: mime, folder: 'Unfiled' }
    if (row.type) { body.docType = row.type }
    const created = await call('POST', '/Documents', body)
    const path = '/Documents(' + created.ID + ')'
    try {
      await call('PUT', path + '/content', row.file, { 'Content-Type': mime })
    } catch (e) {
      await call('DELETE', path).catch(function () {})   // no empty document left behind
      throw e
    }
    const after = await call('GET', path + '?$select=status')
    if (after.status !== 'Duplicate') { return false }
    await call('DELETE', path)
    return true
  }

  return {
    open: async function () {
      const api = this
      const bundle = await api.getModel('i18n').getResourceBundle()
      const t = function (key, args) { return bundle.getText(key, args) }
      const limits = await allowed()
      const model = new JSONModel({ rows: [], running: false })

      const set = function (row, status, state) { row.status = status; row.state = state; model.refresh(true) }
      const canStart = function () { return model.getProperty('/rows').some(function (r) { return r.ready }) && !model.getProperty('/running') }

      const input = document.createElement('input')
      input.type = 'file'
      input.multiple = true
      input.accept = limits.types.join(',')
      input.style.display = 'none'
      document.body.appendChild(input)
      input.addEventListener('change', function () {
        const rows = model.getProperty('/rows')
        Array.prototype.forEach.call(input.files, function (file) {
          const tooBig = file.size > limits.maxMb * 1024 * 1024
          const wrong = limits.types.indexOf(mimeOf(file)) < 0
          rows.push({
            file: file, name: file.name, type: '', ready: !tooBig && !wrong,
            status: tooBig ? t('uploadTooBig', [limits.maxMb]) : wrong ? t('uploadWrongType') : t('uploadReady'),
            state: tooBig || wrong ? 'Warning' : 'None'
          })
        })
        input.value = ''
        model.refresh(true)
        start.setEnabled(canStart())
      })

      const start = new Button({
        text: t('uploadStart'), type: 'Emphasized', enabled: false,
        press: async function () {
          const todo = model.getProperty('/rows').filter(function (r) { return r.ready })
          model.setProperty('/running', true)
          start.setEnabled(false)
          let token
          try { token = await fetchToken() } catch (e) { token = '' }
          const call = caller(token)
          let started = 0; let duplicates = 0; let failed = 0
          for (const row of todo) {
            row.ready = false
            set(row, t('uploadRunning'), 'Information')
            try {
              if (await uploadOne(call, row)) { duplicates++; set(row, t('uploadDuplicate'), 'Warning') } else { started++; set(row, t('uploadStarted'), 'Success') }
            } catch (e) { failed++; set(row, t('uploadFailed', [e.message]), 'Error') }
          }
          model.setProperty('/running', false)
          start.setEnabled(canStart())
          api.refresh()
          MessageToast.show(t('uploadSummary', [started, duplicates, failed]))
        }
      })

      const typeSelect = new Select({
        selectedKey: '{up>type}',
        enabled: '{up>ready}',
        items: [
          new Item({ key: '', text: t('typeAuto') }), new Item({ key: 'invoice', text: t('typeInvoice') }),
          new Item({ key: 'purchaseOrder', text: t('typePurchaseOrder') }), new Item({ key: 'paymentAdvice', text: t('typePaymentAdvice') })
        ]
      })
      const dialog = new Dialog({
        title: t('uploadTitle'),
        contentWidth: '40rem',
        content: new Table({
          noDataText: t('uploadEmpty'),
          columns: [new Column({ header: new Text({ text: t('uploadFile') }) }), new Column({ header: new Text({ text: t('uploadType') }) }), new Column({ header: new Text({ text: t('uploadResult') }) })],
          items: { path: 'up>/rows', template: new ColumnListItem({ cells: [new Text({ text: '{up>name}' }), typeSelect, new ObjectStatus({ text: '{up>status}', state: '{up>state}' })] }), templateShareable: false }
        }),
        buttons: [
          new Button({ text: t('uploadChoose'), press: function () { input.click() } }),
          start,
          new Button({ text: t('uploadClose'), press: function () { dialog.close() } })
        ],
        afterClose: function () { input.remove(); dialog.destroy() }
      })
      dialog.addStyleClass('sapUiContentPadding')
      dialog.setModel(model, 'up')
      dialog.open()
    }
  }
})
