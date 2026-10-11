sap.ui.define([], function () {
  'use strict'

  /**
   * Document preview section.
   *
   * It does not depend on UI5 data binding. It reads the document key from the URL hash
   * (#/Documents(ID=...,IsActiveEntity=true)), so it also works for drafts and after "Create".
   * A timer does two jobs:
   *   1. draws the PDF whenever the shown document changes
   *   2. while a saved document is still Uploaded/Extracting, watches its status and reloads the page
   *      once extraction has finished, so the fields table and status appear without pressing F5
   */

  const absolute = p => new URL(sap.ui.require.toUrl(p), document.baseURI).href
  const LIB_PATH = () => absolute('docx/documents/webviewer/lib')
  const COLORS = { 1: [226, 75, 74], 2: [239, 159, 39], 3: [59, 160, 80] } // red / amber / green
  const TICK_MS = 1500
  const PENDING = ['Uploaded', 'Extracting']

  const state = { timer: null, busy: false, stamp: null, status: null, serviceUrl: '/odata/v4/documents/' }

  const parseHash = () => {
    const m = /Documents\(ID=([0-9a-fA-F-]{36}),IsActiveEntity=(true|false)\)/.exec(decodeURIComponent(location.hash))
    return m ? { ID: m[1], active: m[2] === 'true' } : null
  }

  let loading
  function loadWebViewer () {
    if (window.WebViewer) return Promise.resolve(true)
    if (!loading) {
      loading = new Promise(resolve => {
        const s = document.createElement('script')
        s.src = LIB_PATH() + '/webviewer.min.js'
        s.onload = () => resolve(!!window.WebViewer)
        s.onerror = () => resolve(false)
        document.head.appendChild(s)
      })
    }
    return loading
  }

  const message = (host, text) => {
    host.innerHTML = ''
    const d = document.createElement('div')
    d.style.cssText = 'padding:1rem;color:var(--sapContent_LabelColor,#556b82)'
    d.textContent = text
    host.appendChild(d)
  }

  async function showWebViewer (host, pdfUrl, fields) {
    host.innerHTML = ''
    const instance = await window.WebViewer({
      path: LIB_PATH(),
      licenseKey: window.DOCX_WEBVIEWER_LICENSE || undefined,
      initialDoc: pdfUrl,
      extension: 'pdf', // the URL has no .pdf suffix
      enableAnnotations: true
    }, host)

    const { documentViewer, annotationManager, Annotations } = instance.Core
    documentViewer.addEventListener('documentLoaded', () => {
      const doc = documentViewer.getDocument()
      const list = []
      for (const f of fields) {
        if (f.x == null || f.w == null) continue
        const page = f.page || 1
        const size = doc.getPageInfo(page) // { width, height } in points
        const [r, g, b] = COLORS[f.confidenceCriticality] || COLORS[3]
        // DOX coordinates are fractions (0..1) of the page
        const a = new Annotations.RectangleAnnotation({
          PageNumber: page,
          X: Number(f.x) * size.width,
          Y: Number(f.y) * size.height,
          Width: Number(f.w) * size.width,
          Height: Number(f.h) * size.height,
          StrokeColor: new Annotations.Color(r, g, b, 1),
          StrokeThickness: 1.5,
          Author: 'DOX'
        })
        a.setCustomData('field', f.label || f.name || '')
        a.ReadOnly = true
        list.push(a)
      }
      annotationManager.addAnnotations(list)
      annotationManager.drawAnnotationsFromList(list)
    })
  }

  function showFallback (host, pdfUrl) {
    host.innerHTML = ''
    const frame = document.createElement('iframe')
    frame.src = pdfUrl
    frame.title = 'Document preview'
    frame.style.cssText = 'width:100%;height:100%;border:0'
    host.appendChild(frame)
  }

  async function draw (host, base) {
    try {
      const head = await (await fetch(base + '?$select=mimeType')).json()
      if (!head.mimeType) return message(host, 'Upload a PDF to see the preview.')

      const pdfUrl = base + '/content'
      let fields = []
      try {
        const res = await fetch(base + '/fields?$select=label,name,x,y,w,h,page,confidenceCriticality&$top=500')
        if (res.ok) fields = (await res.json()).value || []
      } catch (e) { /* no fields yet, the PDF is still shown */ }

      if (await loadWebViewer()) await showWebViewer(host, pdfUrl, fields)
      else showFallback(host, pdfUrl)
    } catch (e) {
      message(host, 'Could not load the preview: ' + e.message)
    }
  }

  // reload once when a saved document leaves Uploaded/Extracting
  async function watchStatus (base) {
    const res = await fetch(base + '?$select=status')
    if (!res.ok) return
    const { status } = await res.json()
    const before = state.status
    state.status = status
    if (before && PENDING.includes(before) && !PENDING.includes(status)) location.reload()
  }

  async function tick () {
    if (!state.logged) { state.logged = true; console.log('[docx] preview watcher running') }
    if (state.busy) return
    state.busy = true
    try {
      const host = document.querySelector('.docxViewerHost')
      const key = parseHash()
      if (!host || !key) return
      const base = `${state.serviceUrl}Documents(ID=${key.ID},IsActiveEntity=${key.active})`
      const stamp = key.ID + '|' + key.active
      if (host.dataset.drawn !== stamp) { // new key, or Fiori re-created the empty div
        host.dataset.drawn = stamp
        if (state.stamp !== stamp) { state.stamp = stamp; state.status = null }
        await draw(host, base)
      }
      if (key.active) await watchStatus(base)
    } catch (e) {
      // network hiccup: try again on the next tick
    } finally {
      state.busy = false
    }
  }

  return {
    onRendered (event) {
      try {
        const url = event?.getSource?.()?.getModel?.()?.getServiceUrl?.()
        if (url) state.serviceUrl = url
      } catch (e) { /* keep the default */ }
      if (!state.timer) state.timer = setInterval(tick, TICK_MS)
      tick()
    }
  }
})