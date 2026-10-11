sap.ui.define([], function () {
  'use strict'

  // Where the Apryse WebViewer files live (see README, step "WebViewer").
  // If they are missing, the section falls back to the browser's built-in PDF viewer (no highlights).
  const absolute = p => new URL(sap.ui.require.toUrl(p), document.baseURI).href
  const LIB_PATH = () => absolute('docx/documents/webviewer/lib')

  const COLORS = { 1: [226, 75, 74], 2: [239, 159, 39], 3: [59, 160, 80] } // criticality -> red / amber / green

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
    frame.style.cssText = 'width:100%;height:100%;border:0'
    host.appendChild(frame)
  }

  return {
    async onRendered (event) {
      const control = event.getSource()
      const host = control.getDomRef()
      const ctx = control.getBindingContext()
      if (!host || !ctx) return

      const ID = ctx.getProperty('ID')
      const active = ctx.getProperty('IsActiveEntity')
      const stamp = `${ID}|${active}|${ctx.getProperty('status') || ''}`
      if (host.dataset.stamp === stamp) return // already drawn for this document and status
      host.dataset.stamp = stamp

      const base = `${ctx.getModel().getServiceUrl()}Documents(ID=${ID},IsActiveEntity=${active})`
      try {
        const head = await (await fetch(base + '?$select=mimeType')).json()
        if (!head.mimeType) return message(host, 'Upload a PDF to see the preview.')

        const pdfUrl = base + '/content'
        const res = await fetch(base + '/fields?$select=label,name,x,y,w,h,page,confidenceCriticality&$top=500')
        const fields = res.ok ? (await res.json()).value : []

        if (await loadWebViewer()) await showWebViewer(host, pdfUrl, fields)
        else showFallback(host, pdfUrl)
      } catch (e) {
        message(host, 'Could not load the preview: ' + e.message)
      }
    }
  }
})
