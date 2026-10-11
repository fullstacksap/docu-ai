'use strict'
/**
 * Document Review - a plain JavaScript page (no framework, no build step).
 *
 * Two screens, chosen by the part of the address after the #:
 *   #/            list of documents + upload
 *   #/doc/<id>    review: the PDF on the left with a box around every extracted value,
 *                 the fields on the right (editable, with a confidence filter)
 *
 * It talks to the same CAP service as the rest of the app (OData V4).
 * The PDF is drawn by PDF.js, loaded from a CDN.
 */

const BASE = '/odata/v4/documents'
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
const PENDING = ['Uploaded', 'Extracting']
// Fields that must be filled before the document can be submitted (same list as the server).
const REQUIRED = {
  documentNumber: 'Invoice number', documentDate: 'Invoice date', grossAmount: 'Gross amount',
  currencyCode: 'Currency', senderName: 'Supplier name'
}

// ---------------------------------------------------------------- small helpers

/** h('div', {class: 'x', onclick: fn}, 'text', childElement) builds DOM safely (text is never parsed as HTML). */
function h (tag, attrs, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'value') el.value = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid)
  return el
}
const $ = sel => document.querySelector(sel)
const root = () => $('#app')

function toast (text, error) {
  const t = h('div', { class: 'toast' + (error ? ' error' : '') }, text)
  $('#toasts').append(t)
  setTimeout(() => t.remove(), error ? 8000 : 3500)
}

async function api (method, path, body, headers) {
  const isJson = body !== undefined && !(body instanceof Blob)
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(isJson ? { 'Content-Type': 'application/json' } : {}), ...(headers || {}) },
    body: body === undefined ? undefined : (isJson ? JSON.stringify(body) : body)
  })
  const text = await res.text()
  let json
  try { json = text ? JSON.parse(text) : {} } catch { json = {} }
  if (!res.ok) {
    const err = new Error(json?.error?.message || `Request failed (HTTP ${res.status})`)
    err.status = res.status
    throw err
  }
  return json
}

const docKey = id => `Documents(ID=${id},IsActiveEntity=true)`
const num = v => (v == null || v === '' ? null : Number(v))
/** confidence -> colour band, same cut-offs as the standard Document AI app */
const band = c => (c == null ? 'none' : c < 0.51 ? 'low' : c < 0.8 ? 'mid' : 'high')
const pct = c => (c == null ? '–' : Math.round(c * 100) + '%')
const when = iso => (iso ? new Date(iso).toLocaleString() : '')

let timer = null // the one polling timer of the current screen
const stopTimer = () => { clearInterval(timer); timer = null }

// ---------------------------------------------------------------- router

window.addEventListener('hashchange', route)
window.addEventListener('load', route)

function route () {
  stopTimer()
  const m = /^#\/doc\/([0-9a-fA-F-]{36})$/.exec(location.hash)
  if (m) showReview(m[1])
  else showList()
}

// ---------------------------------------------------------------- list screen

async function showList () {
  root().replaceChildren(
    h('div', { class: 'topbar' }, h('h1', {}, 'Document Review'), h('span', { class: 'spacer' })),
    h('div', { class: 'list', id: 'list' }, h('p', { class: 'muted' }, 'Loading…'))
  )
  await refreshList()
  timer = setInterval(refreshList, 2000)
}

async function refreshList () {
  let docs
  try {
    docs = (await api('GET', '/Documents?$filter=IsActiveEntity eq true&$orderby=createdAt desc&$top=100' +
      '&$select=ID,fileName,status,source,createdAt,submittedRef')).value
  } catch (e) {
    const box = $('#list')
    if (box) box.replaceChildren(h('p', { class: 'banner error' }, 'Could not load documents: ' + e.message))
    return
  }
  const box = $('#list')
  if (!box) return // the user already left this screen
  const file = h('input', { type: 'file', accept: 'application/pdf,.pdf', hidden: true, onchange: e => uploadFile(e.target.files[0]) })
  const zone = h('div', { class: 'dropzone' },
    h('p', {}, 'Drop a PDF here, or'),
    h('button', { class: 'btn primary', onclick: () => file.click() }, 'Choose a PDF'),
    file,
    h('p', { class: 'muted' }, 'PDF only, up to 20 MB.'))
  zone.addEventListener('dragover', e => { e.preventDefault(); zone.classList.add('over') })
  zone.addEventListener('dragleave', () => zone.classList.remove('over'))
  zone.addEventListener('drop', e => { e.preventDefault(); zone.classList.remove('over'); uploadFile(e.dataTransfer.files[0]) })

  const rows = docs.map(d => h('tr', { onclick: () => { location.hash = '#/doc/' + d.ID } },
    h('td', {}, d.fileName || '(no name)'),
    h('td', {}, h('span', { class: 'badge ' + d.status }, d.status)),
    h('td', {}, d.source || ''),
    h('td', {}, when(d.createdAt)),
    h('td', {}, d.submittedRef || '')))
  const table = docs.length
    ? h('table', {}, h('thead', {}, h('tr', {}, ['File', 'Status', 'Source', 'Uploaded', 'SAP reference'].map(t => h('th', {}, t)))), h('tbody', {}, rows))
    : h('p', { class: 'muted' }, 'No documents yet. Upload a PDF to start.')
  box.replaceChildren(zone, table)
}

async function uploadFile (file) {
  if (!file) return
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') return toast('Please choose a PDF file.', true)
  if (file.size > 20 * 1024 * 1024) return toast('That file is larger than 20 MB.', true)
  try {
    toast('Uploading ' + file.name + '…')
    // A new document starts as a draft: create it, attach the file, then activate (= save) it.
    const draft = await api('POST', '/Documents', { fileName: file.name, mimeType: 'application/pdf' })
    const id = draft.ID
    await api('PUT', `/Documents(ID=${id},IsActiveEntity=false)/content`, file, { 'Content-Type': 'application/pdf' })
    await api('POST', `/Documents(ID=${id},IsActiveEntity=false)/DocumentService.draftActivate`, {})
    location.hash = '#/doc/' + id // extraction now runs on the server; the review screen waits for it
  } catch (e) {
    toast('Upload failed: ' + e.message, true)
  }
}

// ---------------------------------------------------------------- review screen

const S = {} // state of the review screen
function resetState (id) {
  Object.assign(S, {
    id, doc: null, fields: [], edits: new Map(), // edits: field ID -> new text (only values that differ from the saved one)
    band: 'all', search: '', showEmpty: false, active: null,
    pdf: null, zoom: 1, renderToken: 0, boxes: new Map()
  })
}

async function showReview (id) {
  resetState(id)
  root().replaceChildren(h('div', { class: 'review' },
    h('div', { class: 'topbar', id: 'topbar' }, h('h1', {}, 'Loading…')),
    h('div', { id: 'banner' }),
    h('div', { class: 'cols' },
      h('div', { class: 'pdf-pane' },
        h('div', { class: 'pdf-tools', id: 'pdftools' }),
        h('div', { class: 'pdf-scroll', id: 'pdfscroll' }, h('div', { class: 'pdf-msg' }, 'Loading preview…'))),
      h('div', { class: 'fields-pane' },
        h('div', { class: 'filters', id: 'filters' }),
        h('div', { class: 'fields', id: 'fields' })))))

  try {
    await loadDoc()
  } catch (e) {
    $('#banner').replaceChildren(h('div', { class: 'banner error' }, 'Could not open this document: ' + e.message))
    $('#topbar').replaceChildren(h('button', { class: 'btn', onclick: () => { location.hash = '#/' } }, '← Documents'))
    return
  }
  renderAll()
  loadPdf() // runs in parallel, the fields are usable before the PDF has finished
  timer = setInterval(pollStatus, 1500)
}

async function loadDoc () {
  S.doc = await api('GET', '/' + docKey(S.id))
  if (!PENDING.includes(S.doc.status)) {
    S.fields = (await api('GET', `/${docKey(S.id)}/fields?$orderby=lineNo,category,name&$top=1000`)).value
      .map(f => ({ ...f, confidence: num(f.confidence), x: num(f.x), y: num(f.y), w: num(f.w), h: num(f.h) }))
  } else {
    S.fields = []
  }
}

/** While the server is still extracting, ask for the status until it changes. */
async function pollStatus () {
  if (!S.doc || !PENDING.includes(S.doc.status)) return
  try {
    const d = await api('GET', `/${docKey(S.id)}?$select=status`)
    if (d.status !== S.doc.status) {
      await loadDoc()
      renderAll()
      drawBoxes()
    }
  } catch (e) { /* try again on the next tick */ }
}

const curVal = f => (S.edits.has(f.ID) ? S.edits.get(f.ID) : f.value)
const isEmpty = v => v == null || String(v).trim() === ''
const locked = () => !S.doc || S.doc.status === 'Submitted' || PENDING.includes(S.doc.status)

function renderAll () {
  renderTopbar()
  renderBanner()
  renderFilters()
  renderFields()
}

function renderTopbar () {
  const d = S.doc
  const busy = PENDING.includes(d.status)
  $('#topbar').replaceChildren(
    h('button', { class: 'btn', onclick: () => { location.hash = '#/' } }, '← Documents'),
    h('h1', {}, d.fileName || 'Document'),
    h('span', { class: 'badge ' + d.status }, d.status),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn', id: 'btnExtract', disabled: busy || d.status === 'Submitted', onclick: extractAgain }, 'Extract again'),
    h('button', { class: 'btn', id: 'btnSave', disabled: true, onclick: () => save().catch(err => toast(err.message, true)) }, 'Save changes'),
    h('button', { class: 'btn primary', id: 'btnSubmit', disabled: locked(), onclick: submit }, 'Submit to SAP'))
  updateToolbar()
}

function updateToolbar () {
  const save = $('#btnSave')
  if (save) {
    save.disabled = locked() || S.edits.size === 0
    save.textContent = S.edits.size ? `Save changes (${S.edits.size})` : 'Save changes'
  }
}

function renderBanner () {
  const d = S.doc
  const b = $('#banner')
  if (d.status === 'Submitted') b.replaceChildren(h('div', { class: 'banner ok' }, `Submitted to SAP. Reference: ${d.submittedRef || ''}  (${when(d.submittedAt)})`))
  else if (d.status === 'Duplicate') b.replaceChildren(h('div', { class: 'banner' }, d.errorText || 'This file was already uploaded.'))
  else if (d.status === 'Failed') b.replaceChildren(h('div', { class: 'banner error' }, d.errorText || 'Extraction failed.'))
  else b.replaceChildren()
}

// ---- filters (right panel, top)

function renderFilters () {
  const withValue = S.fields.filter(f => !isEmpty(f.value))
  const count = b => withValue.filter(f => band(f.confidence) === b).length
  const chip = (key, label, n, dot) => h('button', {
    class: 'chip' + (S.band === key ? ' on' : ''),
    onclick: () => { S.band = key; renderFilters(); renderFields(); applyBoxFilter() }
  }, dot ? h('span', { class: 'dot ' + dot }) : null, `${label} (${n})`)

  $('#filters').replaceChildren(
    h('div', { class: 'chips' },
      chip('all', 'All', withValue.length),
      chip('low', '0–51%', count('low'), 'low'),
      chip('mid', '51–80%', count('mid'), 'mid'),
      chip('high', '80–100%', count('high'), 'high')),
    h('input', {
      type: 'search', placeholder: 'Search fields…', value: S.search,
      oninput: e => { S.search = e.target.value; renderFields(); applyBoxFilter() }
    }),
    h('label', {}, h('input', {
      type: 'checkbox', checked: S.showEmpty,
      onchange: e => { S.showEmpty = e.target.checked; renderFields() }
    }), 'Show empty fields'))
}

function isVisible (f) {
  const v = curVal(f)
  const required = f.lineNo === 0 && REQUIRED[f.name]
  if (isEmpty(v) && !S.showEmpty && !required) return false
  if (S.band !== 'all' && band(f.confidence) !== S.band) return false
  if (S.search) {
    const q = S.search.toLowerCase()
    if (!(`${f.label} ${f.name} ${v ?? ''}`.toLowerCase().includes(q))) return false
  }
  return true
}

// ---- field list (right panel)

function wasText (f) {
  const cur = curVal(f) ?? ''
  const ext = f.extractedValue ?? ''
  if (cur === ext) return ''
  return ext ? `Document AI read: ${ext}` : 'Document AI found nothing here'
}

function renderFields () {
  const wrap = $('#fields')
  if (!wrap) return
  if (PENDING.includes(S.doc.status)) {
    wrap.replaceChildren(h('div', { class: 'working' }, 'Extracting the document… this takes a few seconds. The fields will appear here automatically.'))
    return
  }
  const visible = S.fields.filter(isVisible)
  if (!visible.length) {
    wrap.replaceChildren(h('p', { class: 'muted pad' }, S.fields.length ? 'No fields match this filter.' : 'No fields were extracted.'))
    return
  }
  const groups = new Map()
  for (const f of visible) {
    if (!groups.has(f.lineNo)) groups.set(f.lineNo, [])
    groups.get(f.lineNo).push(f)
  }
  const out = []
  for (const [lineNo, list] of groups) {
    out.push(h('div', { class: 'group-title' }, lineNo === 0 ? 'Header fields' : `Line item ${lineNo}`))
    for (const f of list) out.push(fieldRow(f))
  }
  wrap.replaceChildren(...out)
}

function fieldRow (f) {
  const required = f.lineNo === 0 && REQUIRED[f.name]
  const was = h('div', { class: 'was' }, wasText(f))
  const row = h('div', {
    class: `field ${band(f.confidence)}` + (S.edits.has(f.ID) ? ' dirty' : '') + (S.active === f.ID ? ' active' : ''),
    dataset: undefined, id: 'f-' + f.ID, onclick: () => setActive(f.ID, { scrollPdf: true })
  },
  h('div', { class: 'top' },
    h('span', {}, f.label || f.name, required ? h('span', { class: 'req', title: 'Required to submit' }, '*') : null),
    h('span', { class: 'conf ' + band(f.confidence), title: 'Extraction confidence' }, pct(f.confidence))),
  h('input', {
    type: 'text', value: curVal(f) ?? '', disabled: locked(),
    onfocus: () => setActive(f.ID, { scrollPdf: true }),
    oninput: e => {
      const v = e.target.value
      if (v === (f.value ?? '')) S.edits.delete(f.ID); else S.edits.set(f.ID, v)
      row.classList.toggle('dirty', S.edits.has(f.ID))
      row.classList.remove('missing')
      was.textContent = wasText(f)
      updateToolbar()
    }
  }),
  was)
  return row
}

function setActive (id, opt) {
  S.active = id
  document.querySelectorAll('.field.active').forEach(e => e.classList.remove('active'))
  document.querySelectorAll('.box.active').forEach(e => e.classList.remove('active'))
  $('#f-' + id)?.classList.add('active')
  const box = S.boxes.get(id)
  if (box) {
    box.classList.add('active')
    if (opt?.scrollPdf) {
      const pane = $('#pdfscroll')
      const r = box.getBoundingClientRect()
      const pr = pane.getBoundingClientRect()
      pane.scrollTo({ top: pane.scrollTop + (r.top - pr.top) - pane.clientHeight / 2 + r.height / 2, behavior: 'smooth' })
    }
  }
}

// ---------------------------------------------------------------- PDF (left panel)

let pdfLib
function loadPdfJs () {
  if (window.pdfjsLib) return Promise.resolve(window.pdfjsLib)
  if (!pdfLib) {
    pdfLib = new Promise((resolve, reject) => {
      const s = h('script', { src: PDFJS })
      s.onload = () => {
        window.pdfjsLib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER
        resolve(window.pdfjsLib)
      }
      s.onerror = () => reject(new Error('could not load PDF.js from the internet'))
      document.head.append(s)
    })
  }
  return pdfLib
}

async function loadPdf () {
  const scroll = $('#pdfscroll')
  try {
    const res = await fetch(`${BASE}/${docKey(S.id)}/content`)
    if (!res.ok) throw new Error(`the file could not be downloaded (HTTP ${res.status})`)
    const bytes = await res.arrayBuffer()
    if (!bytes.byteLength) throw new Error('the file is empty')
    const lib = await loadPdfJs()
    S.pdf = await lib.getDocument({ data: bytes }).promise
    renderPdfTools()
    await renderPages()
  } catch (e) {
    if (!$('#pdfscroll')) return
    scroll.replaceChildren(h('div', { class: 'pdf-msg' },
      h('p', {}, 'The preview could not be shown: ' + e.message),
      h('a', { class: 'btn', href: `${BASE}/${docKey(S.id)}/content`, target: '_blank', rel: 'noopener' }, 'Open the PDF in a new tab')))
  }
}

function renderPdfTools () {
  const n = S.pdf.numPages
  const zoomBy = d => { S.zoom = Math.min(3, Math.max(0.4, +(S.zoom + d).toFixed(2))); renderPages() }
  $('#pdftools').replaceChildren(
    h('button', { class: 'btn small', onclick: () => gotoPage(-1) }, '‹'),
    h('span', { id: 'pageInfo' }, `Page 1 / ${n}`),
    h('button', { class: 'btn small', onclick: () => gotoPage(1) }, '›'),
    h('span', { class: 'spacer', style: 'flex:1' }),
    h('button', { class: 'btn small', onclick: () => zoomBy(-0.2) }, '−'),
    h('span', { id: 'zoomInfo' }, Math.round(S.zoom * 100) + '%'),
    h('button', { class: 'btn small', onclick: () => zoomBy(0.2) }, '+'),
    h('button', { class: 'btn small', onclick: () => { S.zoom = 1; renderPages() } }, 'Fit width'))
  $('#pdfscroll').addEventListener('scroll', updatePageInfo)
}

function currentPage () {
  const pane = $('#pdfscroll')
  const top = pane.getBoundingClientRect().top
  let cur = 1
  pane.querySelectorAll('.page').forEach((p, i) => { if (p.getBoundingClientRect().top - top < pane.clientHeight / 3) cur = i + 1 })
  return cur
}
function updatePageInfo () {
  const el = $('#pageInfo')
  if (el && S.pdf) el.textContent = `Page ${currentPage()} / ${S.pdf.numPages}`
}
function gotoPage (delta) {
  const pages = [...document.querySelectorAll('.page')]
  const target = pages[Math.min(pages.length, Math.max(1, currentPage() + delta)) - 1]
  const pane = $('#pdfscroll')
  if (target) pane.scrollTo({ top: pane.scrollTop + target.getBoundingClientRect().top - pane.getBoundingClientRect().top - 16, behavior: 'smooth' })
}

/** Draw every page as a canvas with an empty overlay on top, then place the boxes in the overlays. */
async function renderPages () {
  const token = ++S.renderToken
  const scroll = $('#pdfscroll')
  if (!scroll || !S.pdf) return
  const zi = $('#zoomInfo'); if (zi) zi.textContent = Math.round(S.zoom * 100) + '%'
  const keepTop = scroll.scrollTop / Math.max(1, scroll.scrollHeight)
  const width = Math.max(300, scroll.clientWidth - 32) * S.zoom
  const wrappers = []
  const frag = []
  for (let p = 1; p <= S.pdf.numPages; p++) {
    const page = await S.pdf.getPage(p)
    if (token !== S.renderToken) return // a newer render started
    const base = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: width / base.width })
    const dpr = window.devicePixelRatio || 1
    const canvas = h('canvas', {})
    canvas.width = Math.floor(viewport.width * dpr)
    canvas.height = Math.floor(viewport.height * dpr)
    canvas.style.width = viewport.width + 'px'
    canvas.style.height = viewport.height + 'px'
    const overlay = h('div', { class: 'overlay', id: 'ov-' + p })
    const wrap = h('div', { class: 'page', style: `width:${viewport.width}px;height:${viewport.height}px` }, canvas, overlay)
    wrappers.push({ page, canvas, viewport, dpr })
    frag.push(wrap)
  }
  if (token !== S.renderToken) return
  scroll.replaceChildren(...frag)
  scroll.scrollTop = keepTop * scroll.scrollHeight
  drawBoxes()
  for (const w of wrappers) {
    if (token !== S.renderToken) return
    await w.page.render({
      canvasContext: w.canvas.getContext('2d'),
      viewport: w.viewport,
      transform: w.dpr !== 1 ? [w.dpr, 0, 0, w.dpr, 0, 0] : null
    }).promise
  }
  updatePageInfo()
}

/** One box per field that has a position. Coordinates are fractions (0..1) of the page, so they use percentages. */
function drawBoxes () {
  S.boxes = new Map()
  document.querySelectorAll('.overlay').forEach(o => o.replaceChildren())
  for (const f of S.fields) {
    if (f.x == null || f.w == null || isEmpty(f.value)) continue
    const ov = $('#ov-' + (f.page || 1))
    if (!ov) continue
    const box = h('div', {
      class: 'box ' + band(f.confidence),
      title: `${f.label || f.name}: ${f.value}  (${pct(f.confidence)})`,
      style: `left:${f.x * 100}%;top:${f.y * 100}%;width:${f.w * 100}%;height:${f.h * 100}%`,
      onclick: () => {
        // make sure the field is visible in the list, then select it
        if (!isVisible(f)) { S.band = 'all'; S.search = ''; renderFilters(); renderFields() }
        setActive(f.ID)
        $('#f-' + f.ID)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
        $('#f-' + f.ID + ' input')?.focus({ preventScroll: true })
      }
    })
    ov.append(box)
    S.boxes.set(f.ID, box)
  }
  applyBoxFilter()
  if (S.active) S.boxes.get(S.active)?.classList.add('active')
}

/** The filter chips and the search box also hide the boxes on the PDF. */
function applyBoxFilter () {
  for (const f of S.fields) {
    const box = S.boxes.get(f.ID)
    if (!box) continue
    let show = true
    if (S.band !== 'all' && band(f.confidence) !== S.band) show = false
    if (show && S.search) show = `${f.label} ${f.name} ${curVal(f) ?? ''}`.toLowerCase().includes(S.search.toLowerCase())
    box.classList.toggle('hidden', !show)
  }
}

// ---------------------------------------------------------------- actions

/** Save = open the document for editing (a draft), write the changed values, activate. */
async function save () {
  if (!S.edits.size) return
  const btn = $('#btnSave'); if (btn) btn.disabled = true
  try {
    await api('POST', `/${docKey(S.id)}/DocumentService.draftEdit`, { PreserveChanges: true })
    for (const [fieldId, value] of S.edits) {
      await api('PATCH', `/ExtractedFields(ID=${fieldId},IsActiveEntity=false)`, { value: value === '' ? null : value })
    }
    await api('POST', `/Documents(ID=${S.id},IsActiveEntity=false)/DocumentService.draftActivate`, {})
  } catch (e) {
    // do not leave a half-finished draft behind
    try { await api('DELETE', `/Documents(ID=${S.id},IsActiveEntity=false)`) } catch { /* nothing to discard */ }
    updateToolbar()
    throw new Error('Saving failed: ' + e.message)
  }
  S.edits.clear()
  await loadDoc()
  renderAll()
  drawBoxes()
  toast('Changes saved.')
}

async function submit () {
  const missing = S.fields.filter(f => f.lineNo === 0 && REQUIRED[f.name] && isEmpty(curVal(f)))
  if (missing.length) {
    renderFields()
    for (const f of missing) $('#f-' + f.ID)?.classList.add('missing')
    $('#f-' + missing[0].ID)?.scrollIntoView({ block: 'center' })
    return toast('Fill in: ' + missing.map(f => REQUIRED[f.name]).join(', '), true)
  }
  try {
    await save()
    await api('POST', `/${docKey(S.id)}/DocumentService.submit`, {})
    await loadDoc()
    renderAll()
    toast('Submitted to SAP (mock).')
  } catch (e) {
    toast(e.message, true)
    try { await loadDoc(); renderAll() } catch { /* keep what is shown */ }
  }
}

async function extractAgain () {
  const changed = S.edits.size || S.doc.status === 'Reviewed'
  if (changed && !confirm('Extracting again replaces the extracted values, including your corrections. Continue?')) return
  try {
    S.edits.clear()
    await api('POST', `/${docKey(S.id)}/DocumentService.extract`, {})
    await loadDoc()
    renderAll()
    drawBoxes()
  } catch (e) {
    toast(e.message, true)
  }
}