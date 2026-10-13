'use strict'
/**
 * Document Review - a plain JavaScript page (no framework, no build step).
 *
 * Two screens, chosen by the part of the address after the #:
 *   #/            list of documents + upload
 *   #/doc/<id>    review: PDF on the left, extracted fields on the right
 *
 * Design rules that keep it usable for 3 fields or 300, 1 page or 100:
 *   - the field list opens on "Needs attention" (uncertain or missing values), not on everything
 *   - fields are compact one-line rows, grouped and collapsible; line items are a table
 *   - the PDF draws pages only when they are near the screen; a page strip + "next issue" jump around
 *   - the filters also decide which boxes are drawn on the PDF
 *
 * It talks to the same CAP service as the rest of the app (OData V4). The PDF is drawn by PDF.js (CDN).
 */

const BASE = '/odata/v4/documents'
const PDFJS = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js'
const PDFJS_WORKER = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js'
const PENDING = ['Uploaded', 'Extracting']
const LINE_PAGE = 50 // line-item rows shown per "show more"
// Fields that must be filled before the document can be submitted (same list as the server).
const REQUIRED = {
  documentNumber: 'Invoice number', documentDate: 'Invoice date', grossAmount: 'Gross amount',
  currencyCode: 'Currency', senderName: 'Supplier name'
}
const CAT_ORDER = ['document', 'sender', 'amounts', 'payment', 'details']
const CAT_LABEL = { document: 'Document', sender: 'Supplier', amounts: 'Amounts', payment: 'Payment', details: 'Details', receiver: 'Buyer' }
const catLabel = c => CAT_LABEL[c] || (c ? c[0].toUpperCase() + c.slice(1) : 'Other')

// ---------------------------------------------------------------- small helpers

/** h('div', {class: 'x', onclick: fn}, 'text', childElement) builds DOM safely (text is never parsed as HTML). */
function h (tag, attrs, ...kids) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue
    if (k === 'class') el.className = v
    else if (k === 'data') Object.assign(el.dataset, v)
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (k === 'value') el.value = v
    else el.setAttribute(k, v === true ? '' : v)
  }
  for (const kid of kids.flat()) if (kid != null && kid !== false) el.append(kid)
  return el
}
const $ = sel => document.querySelector(sel)
const root = () => $('#app')
const raf = fn => requestAnimationFrame(fn)

function toast (text, error) {
  const t = h('div', { class: 'toast' + (error ? ' error' : '') }, text)
  $('#toasts').append(t)
  setTimeout(() => t.remove(), error ? 8000 : 3500)
}

// On BTP the approuter protects every change (POST/PUT/PATCH/DELETE) with a CSRF token.
// We ask for one once ("Fetch") and send it along. Locally nothing checks it, which is harmless.
let csrf = null
async function csrfToken (force) {
  if (csrf && !force) return csrf
  try {
    const res = await fetch(BASE + '/', { headers: { 'X-CSRF-Token': 'Fetch' } })
    csrf = res.headers.get('X-CSRF-Token') || ''
  } catch { csrf = '' }
  return csrf
}

async function api (method, path, body, headers, retried) {
  const isJson = body !== undefined && !(body instanceof Blob)
  const changes = method !== 'GET'
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(isJson ? { 'Content-Type': 'application/json' } : {}),
      ...(changes ? { 'X-CSRF-Token': (await csrfToken()) || 'unused' } : {}),
      ...(headers || {})
    },
    body: body === undefined ? undefined : (isJson ? JSON.stringify(body) : body)
  })
  if (res.status === 403 && changes && !retried && res.headers.get('X-CSRF-Token') === 'Required') {
    await csrfToken(true) // the token expired: get a fresh one and try once more
    return api(method, path, body, headers, true)
  }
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
const norm = v => (v == null ? '' : String(v).trim())
const isEmpty = v => norm(v) === ''
/** confidence -> colour band, same cut-offs as the standard Document AI app */
const band = c => (c == null ? 'none' : c < 0.51 ? 'low' : c < 0.8 ? 'mid' : 'high')
const pct = c => (c == null ? '–' : Math.round(c * 100) + '%')
const when = iso => (iso ? new Date(iso).toLocaleString() : '')
const store = {
  get: k => { try { return localStorage.getItem(k) } catch { return null } },
  set: (k, v) => { try { localStorage.setItem(k, v) } catch { /* private mode: ignore */ } }
}

// Everything the review screen starts (timers, listeners) is registered here and undone when we leave.
let cleanups = []
const onCleanup = fn => cleanups.push(fn)
function leave () { cleanups.forEach(fn => { try { fn() } catch { /* ignore */ } }); cleanups = [] }

// ---------------------------------------------------------------- router

window.addEventListener('hashchange', route)
window.addEventListener('load', route)

function route () {
  leave()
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
  const t = setInterval(refreshList, 2000)
  onCleanup(() => clearInterval(t))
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

// ---------------------------------------------------------------- review screen: state

const S = {}
function resetState (id) {
  for (const k of Object.keys(S)) delete S[k]
  Object.assign(S, {
    id, doc: null,
    fields: [], byId: new Map(), header: [], lines: new Map(), cols: [],
    pending: new Map(), // field ID -> { value?, reviewed? }  (unsaved changes)
    tab: 'attention', scope: 'all', conf: 'all', search: '', showEmpty: false,
    collapsed: new Set(), tableLimit: LINE_PAGE,
    active: null, view: window.innerWidth < 900 ? 'fields' : 'both',
    pdf: null, pages: [], boxes: new Map(), curPage: 1, fit: 'width', zoom: 1
  })
}

// ---- what is true about a field (all derived, so the screen always agrees with itself)
const pendingOf = f => S.pending.get(f.ID)
const val = f => (pendingOf(f)?.value !== undefined ? pendingOf(f).value : f.value)
const isRequired = f => f.lineNo === 0 && !!REQUIRED[f.name]
const isEdited = f => norm(val(f)) !== norm(f.extractedValue)
const isReviewed = f => !!(f.reviewed || pendingOf(f)?.reviewed || isEdited(f))
/** A field needs a human when it is uncertain and nobody has checked it, or a required value is missing. */
const needsAttention = f => {
  if (isRequired(f) && isEmpty(val(f))) return true
  return !isEmpty(val(f)) && ['low', 'mid'].includes(band(f.confidence)) && !isReviewed(f)
}
const locked = () => !S.doc || S.doc.status === 'Submitted' || PENDING.includes(S.doc.status)

// ---- the filters
const passTab = f => S.tab === 'all' || (S.tab === 'attention' ? needsAttention(f) : isEdited(f))
const passScope = f => S.scope === 'all' || f.page == null || f.page === S.curPage
const passConf = f => S.conf === 'all' || band(f.confidence) === S.conf
const passSearch = f => !S.search || `${f.label} ${f.name} ${val(f) ?? ''}`.toLowerCase().includes(S.search.toLowerCase())
const passEmpty = f => !isEmpty(val(f)) || isRequired(f) || S.showEmpty
const visible = f => passTab(f) && passScope(f) && passConf(f) && passSearch(f) && passEmpty(f)
const cellPasses = f => passTab(f) && passScope(f) && passConf(f) && passSearch(f)
const rowVisible = lineNo => (S.lines.get(lineNo) || []).some(cellPasses)
const fieldShown = f => (f.lineNo === 0 ? visible(f) : rowVisible(f.lineNo))

// ---------------------------------------------------------------- review screen: load + frame

async function showReview (id) {
  resetState(id)
  root().replaceChildren(h('div', { class: 'review' },
    h('div', { class: 'topbar', id: 'topbar' }, h('h1', {}, 'Loading…')),
    h('div', { id: 'banner' }),
    h('div', { class: 'cols', id: 'cols', data: { view: S.view } },
      h('div', { class: 'pdf-pane' },
        h('div', { class: 'pdf-tools', id: 'pdftools' }),
        h('div', { class: 'pdf-body' },
          h('div', { class: 'strip', id: 'strip' }),
          h('div', { class: 'pdf-scroll', id: 'pdfscroll' }, h('div', { class: 'pdf-msg' }, 'Loading preview…')))),
      h('div', { class: 'splitter', id: 'splitter', title: 'Drag to resize' }),
      h('div', { class: 'fields-pane' },
        h('div', { class: 'filters', id: 'filters' }),
        h('div', { class: 'fields', id: 'fields' }),
        h('div', { class: 'details', id: 'details' })))))
  const w = Number(store.get('docx.fieldsWidth'))
  if (w >= 300 && w <= 900) $('#cols').style.setProperty('--fields-w', w + 'px')

  try {
    await loadDoc()
  } catch (e) {
    $('#banner').replaceChildren(h('div', { class: 'banner error' }, 'Could not open this document: ' + e.message))
    $('#topbar').replaceChildren(h('button', { class: 'btn', onclick: () => { location.hash = '#/' } }, '← Documents'))
    return
  }
  renderAll()
  setupSplitter()
  setupGlobalHandlers()
  loadPdf() // runs in parallel: the fields are usable before the PDF has finished
  const t = setInterval(pollStatus, 1500)
  onCleanup(() => clearInterval(t))
}

async function loadDoc () {
  S.doc = await api('GET', '/' + docKey(S.id))
  S.fields = []
  if (!PENDING.includes(S.doc.status)) {
    S.fields = (await api('GET', `/${docKey(S.id)}/fields?$orderby=lineNo,category,name&$top=5000`)).value
      .map(f => ({ ...f, confidence: num(f.confidence), x: num(f.x), y: num(f.y), w: num(f.w), h: num(f.h) }))
  }
  S.byId = new Map(S.fields.map(f => [f.ID, f]))
  S.header = S.fields.filter(f => f.lineNo === 0)
  S.lines = new Map()
  const cols = new Map()
  for (const f of S.fields) {
    if (f.lineNo === 0) continue
    if (!S.lines.has(f.lineNo)) S.lines.set(f.lineNo, [])
    S.lines.get(f.lineNo).push(f)
    if (!cols.has(f.name)) cols.set(f.name, f.label || f.name)
  }
  S.cols = [...cols].map(([name, label]) => ({ name, label }))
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
      updateStrip()
    }
  } catch (e) { /* try again on the next tick */ }
}

function renderAll () {
  renderTopbar()
  renderBanner()
  renderFilters()
  renderList()
  renderDetails()
}

// ---------------------------------------------------------------- top bar, banner

function renderTopbar () {
  const d = S.doc
  const busy = PENDING.includes(d.status)
  const seg = (v, label) => h('button', {
    class: 'segbtn' + (S.view === v ? ' on' : ''), data: { v },
    onclick: () => setView(v)
  }, label)
  $('#topbar').replaceChildren(
    h('button', { class: 'btn', onclick: () => { location.hash = '#/' } }, '← Documents'),
    h('h1', { title: d.fileName || '' }, d.fileName || 'Document'),
    h('span', { class: 'badge ' + d.status }, d.status),
    h('span', { class: 'spacer' }),
    h('div', { class: 'seg', role: 'group', 'aria-label': 'Layout' }, seg('both', 'Both'), seg('pdf', 'PDF'), seg('fields', 'Fields')),
    h('button', { class: 'btn', id: 'btnExtract', disabled: busy || d.status === 'Submitted', onclick: extractAgain }, 'Extract again'),
    h('button', { class: 'btn', id: 'btnSave', disabled: true, onclick: () => save().catch(err => toast(err.message, true)) }, 'Save changes'),
    h('button', { class: 'btn primary', id: 'btnSubmit', disabled: locked(), onclick: submit }, 'Submit to SAP'))
  updateToolbar()
}

function updateToolbar () {
  const b = $('#btnSave')
  if (!b) return
  b.disabled = locked() || S.pending.size === 0
  b.textContent = S.pending.size ? `Save changes (${S.pending.size})` : 'Save changes'
}

function setView (v) {
  S.view = v
  $('#cols').dataset.view = v
  document.querySelectorAll('.segbtn').forEach(b => b.classList.toggle('on', b.dataset.v === v))
  relayoutSoon()
}

function renderBanner () {
  const d = S.doc
  const b = $('#banner')
  if (d.status === 'Submitted') b.replaceChildren(h('div', { class: 'banner ok' }, `Submitted to SAP. Reference: ${d.submittedRef || ''}  (${when(d.submittedAt)})`))
  else if (d.status === 'Duplicate') b.replaceChildren(h('div', { class: 'banner' }, d.errorText || 'This file was already uploaded.'))
  else if (d.status === 'Failed') b.replaceChildren(h('div', { class: 'banner error' }, d.errorText || 'Extraction failed.'))
  else b.replaceChildren()
}

// ---------------------------------------------------------------- field panel: filters

function counts () {
  let attention = 0; let edited = 0; let total = 0
  for (const f of S.fields) {
    if (!isEmpty(val(f)) || isRequired(f)) total++
    if (needsAttention(f)) attention++
    if (isEdited(f)) edited++
  }
  return { attention, edited, total }
}

function renderFilters () {
  const pages = S.pdf?.numPages || Math.max(1, ...S.fields.map(f => f.page || 1))
  const tab = (key, label) => h('button', {
    class: 'tab' + (S.tab === key ? ' on' : ''), data: { tab: key },
    onclick: () => { S.tab = key; S.tableLimit = LINE_PAGE; refreshFilterUi(); renderList(); applyBoxFilter() }
  }, label, ' ', h('span', { class: 'count', data: { count: key } }, '0'))
  const chip = (key, label, dot) => h('button', {
    class: 'chip' + (S.conf === key ? ' on' : ''), data: { conf: key },
    onclick: () => { S.conf = key; refreshFilterUi(); renderList(); applyBoxFilter() }
  }, dot ? h('span', { class: 'dot ' + dot }) : null, label)

  $('#filters').replaceChildren(
    h('div', { class: 'tabs', role: 'tablist' }, tab('attention', 'Needs attention'), tab('all', 'All'), tab('edited', 'Edited')),
    h('div', { class: 'row2' },
      h('input', {
        type: 'search', placeholder: 'Search fields…', value: S.search, 'aria-label': 'Search fields',
        oninput: e => { S.search = e.target.value; S.tableLimit = LINE_PAGE; renderList(); applyBoxFilter() }
      }),
      pages > 1
        ? h('div', { class: 'seg small', role: 'group', 'aria-label': 'Pages' },
          h('button', { class: 'segbtn' + (S.scope === 'all' ? ' on' : ''), data: { scope: 'all' }, onclick: () => setScope('all') }, 'All pages'),
          h('button', { class: 'segbtn' + (S.scope === 'page' ? ' on' : ''), data: { scope: 'page' }, id: 'scopePage', onclick: () => setScope('page') }, 'This page'))
        : null),
    h('details', { class: 'more' },
      h('summary', {}, 'More filters'),
      h('div', { class: 'chips' },
        chip('all', 'Any confidence'), chip('low', '0–51%', 'low'), chip('mid', '51–80%', 'mid'), chip('high', '80–100%', 'high')),
      h('label', { class: 'check' }, h('input', {
        type: 'checkbox', checked: S.showEmpty,
        onchange: e => { S.showEmpty = e.target.checked; renderList() }
      }), 'Show empty fields')))
  refreshFilterUi()
}

function setScope (s) {
  S.scope = s
  refreshFilterUi()
  renderList()
  applyBoxFilter()
}

/** Update counts and the selected state of tabs/chips/scope without rebuilding them (keeps typing focus). */
function refreshFilterUi () {
  const c = counts()
  document.querySelectorAll('.tab').forEach(t => {
    t.classList.toggle('on', t.dataset.tab === S.tab)
    const n = t.querySelector('.count')
    n.textContent = c[t.dataset.tab === 'all' ? 'total' : t.dataset.tab]
  })
  document.querySelectorAll('.chip').forEach(t => t.classList.toggle('on', t.dataset.conf === S.conf))
  document.querySelectorAll('[data-scope]').forEach(t => t.classList.toggle('on', t.dataset.scope === S.scope))
  const sp = $('#scopePage'); if (sp) sp.textContent = `Page ${S.curPage}`
}

// ---------------------------------------------------------------- field panel: list

function emptyMessage () {
  if (!S.fields.length) return h('div', { class: 'empty' }, 'No fields were extracted.')
  if (S.tab === 'attention' && !S.search && S.conf === 'all' && S.scope === 'all') {
    return h('div', { class: 'empty' },
      h('div', { class: 'big' }, '✓ Nothing needs attention'),
      h('p', {}, 'Every uncertain value has been checked.'),
      h('button', { class: 'btn', onclick: () => { S.tab = 'all'; refreshFilterUi(); renderList(); applyBoxFilter() } }, 'Show all fields'))
  }
  if (S.tab === 'edited' && !S.search) return h('div', { class: 'empty' }, 'You have not changed any values yet.')
  return h('div', { class: 'empty' }, 'No fields match these filters.')
}

function renderList () {
  const wrap = $('#fields')
  if (!wrap) return
  if (PENDING.includes(S.doc.status)) {
    wrap.replaceChildren(h('div', { class: 'working' }, 'Extracting the document… this takes a few seconds. The fields will appear here automatically.'))
    return
  }
  const out = []

  // header fields, grouped by category
  const groups = new Map()
  for (const f of S.header) {
    if (!visible(f)) continue
    const c = f.category || 'other'
    if (!groups.has(c)) groups.set(c, [])
    groups.get(c).push(f)
  }
  const keys = [...groups.keys()].sort((a, b) => {
    const ia = CAT_ORDER.indexOf(a); const ib = CAT_ORDER.indexOf(b)
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b)
  })
  for (const c of keys) {
    const list = groups.get(c)
    const open = !S.collapsed.has(c) || !!S.search // while searching, show every match
    const issues = list.filter(needsAttention).length
    out.push(h('section', { class: 'group' },
      h('button', {
        class: 'group-title', 'aria-expanded': open ? 'true' : 'false',
        onclick: () => { open ? S.collapsed.add(c) : S.collapsed.delete(c); renderList() }
      }, h('span', { class: 'chev' }, open ? '▾' : '▸'), catLabel(c), h('span', { class: 'n' }, String(list.length)),
      issues ? h('span', { class: 'warn', title: 'Need attention' }, '⚠ ' + issues) : null),
      open ? list.map(fieldRow) : null))
  }

  // line items as a table
  const lineKeys = [...S.lines.keys()].filter(rowVisible)
  if (lineKeys.length) {
    const open = !S.collapsed.has('__lines') || !!S.search
    const shown = lineKeys.slice(0, S.tableLimit)
    const issues = lineKeys.reduce((n, k) => n + S.lines.get(k).filter(needsAttention).length, 0)
    out.push(h('section', { class: 'group' },
      h('button', {
        class: 'group-title', 'aria-expanded': open ? 'true' : 'false',
        onclick: () => { open ? S.collapsed.add('__lines') : S.collapsed.delete('__lines'); renderList() }
      }, h('span', { class: 'chev' }, open ? '▾' : '▸'), 'Line items', h('span', { class: 'n' }, String(lineKeys.length)),
      issues ? h('span', { class: 'warn', title: 'Need attention' }, '⚠ ' + issues) : null),
      open ? lineTable(shown) : null,
      open && lineKeys.length > shown.length
        ? h('button', {
          class: 'btn more-rows',
          onclick: () => { S.tableLimit += LINE_PAGE; renderList() }
        }, `Show ${Math.min(LINE_PAGE, lineKeys.length - shown.length)} more (${lineKeys.length - shown.length} left)`)
        : null))
  }

  wrap.replaceChildren(...(out.length ? out : [emptyMessage()]))
}

function fieldRow (f) {
  const multi = (S.pdf?.numPages || 1) > 1
  const was = h('div', { class: 'was' }, wasText(f))
  const input = h('input', {
    type: 'text', value: val(f) ?? '', disabled: locked(), 'aria-label': f.label || f.name,
    onfocus: () => setActive(f.ID, { pdf: true }),
    oninput: e => onEdit(f, e.target.value),
    onkeydown: e => enterToNext(e, f)
  })
  const row = h('div', {
    class: `field b-${band(f.confidence)}`, data: { fid: f.ID },
    onclick: e => { if (e.target === row || e.target.classList.contains('lbl')) { setActive(f.ID, { pdf: true }); input.focus({ preventScroll: true }) } }
  },
  h('span', { class: 'dot ' + band(f.confidence), title: `Confidence ${pct(f.confidence)}` }),
  h('span', { class: 'lbl', title: f.label || f.name }, f.label || f.name, isRequired(f) ? h('span', { class: 'req', title: 'Required to submit' }, '*') : null,
    multi && f.page ? h('span', { class: 'pg' }, 'p' + f.page) : null),
  input,
  h('span', { class: 'conf ' + band(f.confidence) }, pct(f.confidence)),
  locked() ? h('span', {}) : okButton(f),
  was)
  paint(f, row)
  return row
}

function okButton (f) {
  return h('button', {
    class: 'ok', title: 'Mark as checked', 'aria-label': 'Mark as checked',
    onclick: e => { e.stopPropagation(); markChecked(f) }
  }, '✓')
}

/** The ✓ at the end of a table row is filled when nothing in that row needs attention any more. */
function refreshRowOk () {
  document.querySelectorAll('.rowok').forEach(b => {
    const cells = S.lines.get(Number(b.dataset.line)) || []
    b.classList.toggle('on', !cells.some(needsAttention))
    b.textContent = '✓'
  })
}

function enterToNext (e, f) {
  if (e.key !== 'Enter' || e.isComposing) return
  e.preventDefault()
  markChecked(f)
  gotoIssue(1)
}

function lineTable (keys) {
  const head = h('tr', {}, h('th', { class: 'n' }, '#'), S.cols.map(c => h('th', {}, c.label)), locked() ? null : h('th', { class: 'okcol', title: 'Mark the whole row as checked' }, '✓'))
  const rows = keys.map(k => {
    const byName = new Map(S.lines.get(k).map(f => [f.name, f]))
    return h('tr', {}, h('td', { class: 'n' }, String(k)), S.cols.map(c => {
      const f = byName.get(c.name)
      if (!f) return h('td', {})
      const td = h('td', { class: `cell b-${band(f.confidence)}`, data: { fid: f.ID } },
        h('input', {
          type: 'text', value: val(f) ?? '', disabled: locked(), title: `${f.label || f.name} • ${pct(f.confidence)}`,
          'aria-label': `${f.label || f.name}, line ${k}`,
          onfocus: () => setActive(f.ID, { pdf: true }),
          oninput: e => onEdit(f, e.target.value),
          onkeydown: e => enterToNext(e, f)
        }))
      paint(f, td)
      return td
    }), locked() ? null : h('td', { class: 'okcol' }, h('button', {
      class: 'ok rowok', data: { line: k }, title: 'Mark the whole row as checked', 'aria-label': `Mark line ${k} as checked`,
      onclick: () => { S.lines.get(k).forEach(markChecked); refreshRowOk() }
    })))
  })
  const wrap = h('div', { class: 'tablewrap' }, h('table', { class: 'items' }, h('thead', {}, head), h('tbody', {}, rows)))
  queueMicrotask(refreshRowOk)
  return wrap
}

function wasText (f) {
  if (!isEdited(f)) return ''
  return isEmpty(f.extractedValue) ? 'Document AI found nothing here' : `Document AI read: ${f.extractedValue}`
}

/** Refresh the look of one field (every place it is shown) without rebuilding the list. */
function paint (f, only) {
  const els = only ? [only] : document.querySelectorAll(`[data-fid="${f.ID}"]`)
  els.forEach(el => {
    el.classList.toggle('dirty', pendingOf(f)?.value !== undefined)
    el.classList.toggle('edited', isEdited(f))
    el.classList.toggle('reviewed', isReviewed(f))
    el.classList.toggle('missing', isRequired(f) && isEmpty(val(f)) && el.classList.contains('flag'))
    const was = el.querySelector('.was'); if (was) was.textContent = wasText(f)
    const ok = el.querySelector('.ok'); if (ok) ok.classList.toggle('on', isReviewed(f))
  })
}

function onEdit (f, v) {
  const p = { ...(pendingOf(f) || {}) }
  if (norm(v) === norm(f.value) && v === (f.value ?? '')) delete p.value
  else p.value = v
  if (p.value !== undefined) p.reviewed = true // editing a value counts as having checked it
  if (p.value === undefined && !p.reviewed) S.pending.delete(f.ID)
  else S.pending.set(f.ID, p)
  document.querySelectorAll(`[data-fid="${f.ID}"]`).forEach(el => el.classList.remove('flag'))
  paint(f)
  afterChange()
}

function markChecked (f) {
  if (isReviewed(f)) return
  S.pending.set(f.ID, { ...(pendingOf(f) || {}), reviewed: true })
  paint(f)
  afterChange()
}

/** Cheap updates after any change: counts, save button, page badges. The list itself is not rebuilt. */
function afterChange () {
  refreshRowOk()
  refreshFilterUi()
  updateToolbar()
  updateStrip()
}

function renderDetails () {
  const d = S.doc
  const row = (k, v) => v == null || v === '' ? null : h('div', { class: 'kv' }, h('span', {}, k), h('span', {}, String(v)))
  $('#details').replaceChildren(h('details', {},
    h('summary', {}, 'Document details'),
    row('Extraction job', d.doxJobId), row('Schema', d.schemaName && `${d.schemaName} v${d.schemaVersion || ''}`),
    row('Pages', d.pageCount), row('Size', d.fileSize != null && Number(d.fileSize).toLocaleString() + ' bytes'),
    row('SHA-256', d.fileHash), row('Source', d.source), row('Uploaded', when(d.createdAt))))
}

// ---------------------------------------------------------------- selecting a field <-> its box

/** Make sure a field is actually on screen in the list (filters, collapsed groups, table paging). */
function reveal (f) {
  let redo = false
  if (!fieldShown(f)) {
    S.tab = 'all'; S.conf = 'all'; S.search = ''; S.scope = 'all'
    if (isEmpty(val(f))) S.showEmpty = true
    redo = true
  }
  if (f.lineNo === 0) {
    const c = f.category || 'other'
    if (S.collapsed.has(c)) { S.collapsed.delete(c); redo = true }
  } else {
    if (S.collapsed.has('__lines')) { S.collapsed.delete('__lines'); redo = true }
    const idx = [...S.lines.keys()].filter(rowVisible).indexOf(f.lineNo)
    if (idx >= S.tableLimit) { S.tableLimit = Math.ceil((idx + 1) / LINE_PAGE) * LINE_PAGE; redo = true }
  }
  if (redo) { renderFilters(); renderList(); applyBoxFilter() }
}

function setActive (id, o = {}) {
  const f = S.byId.get(id)
  if (!f) return
  if (o.reveal) reveal(f)
  S.active = id
  document.querySelectorAll('.active').forEach(e => e.classList.remove('active'))
  document.querySelectorAll(`[data-fid="${id}"]`).forEach(e => e.classList.add('active'))
  const box = S.boxes.get(id)
  if (box) box.classList.add('active')
  if (o.pdf && box) scrollPdfTo(box)
  if (o.list) scrollListTo(id)
  if (o.focus) document.querySelector(`[data-fid="${id}"] input`)?.focus({ preventScroll: true })
}

function scrollPdfTo (box) {
  const pane = $('#pdfscroll')
  if (!pane || box.classList.contains('hidden')) return
  const r = box.getBoundingClientRect(); const pr = pane.getBoundingClientRect()
  if (r.top < pr.top + 40 || r.bottom > pr.bottom - 40) {
    pane.scrollTo({ top: pane.scrollTop + (r.top - pr.top) - pane.clientHeight / 3, behavior: 'smooth' })
  }
}

function scrollListTo (id) {
  const c = $('#fields'); const el = c?.querySelector(`[data-fid="${id}"]`)
  if (!el) return
  const r = el.getBoundingClientRect(); const cr = c.getBoundingClientRect()
  if (r.top < cr.top + 30 || r.bottom > cr.bottom - 30) c.scrollTop += r.top - cr.top - c.clientHeight / 3
}

// ---------------------------------------------------------------- PDF: loading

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
      s.onerror = () => { pdfLib = null; reject(new Error('could not load PDF.js from the internet')) }
      document.head.append(s)
    })
  }
  return pdfLib
}

function pdfMessage (text) {
  const scroll = $('#pdfscroll')
  if (!scroll) return
  $('#strip').replaceChildren()
  scroll.replaceChildren(h('div', { class: 'pdf-msg' },
    h('p', {}, 'The preview could not be shown: ' + text),
    h('a', { class: 'btn', href: `${BASE}/${docKey(S.id)}/content`, target: '_blank', rel: 'noopener' }, 'Open the PDF in a new tab')))
}

async function loadPdf () {
  const id = S.id
  try {
    const res = await fetch(`${BASE}/${docKey(id)}/content`)
    if (!res.ok) throw new Error(`the file could not be downloaded (HTTP ${res.status})`)
    const bytes = await res.arrayBuffer()
    if (!bytes.byteLength) throw new Error('the file is empty')
    const lib = await loadPdfJs()
    const pdf = await lib.getDocument({ data: bytes }).promise
    if (S.id !== id) return // the user already moved on
    S.pdf = pdf
    await initPages()
  } catch (e) {
    if (S.id === id) pdfMessage(e.message)
  }
}

// ---------------------------------------------------------------- PDF: pages (drawn only when near the screen)

async function initPages () {
  const scroll = $('#pdfscroll')
  const n = S.pdf.numPages
  const sizes = []
  for (let i = 1; i <= n; i += 10) { // read page sizes in small batches (cheap, nothing is drawn yet)
    const batch = await Promise.all(Array.from({ length: Math.min(10, n - i + 1) }, (_, k) => S.pdf.getPage(i + k)))
    batch.forEach(p => { const vp = p.getViewport({ scale: 1 }); sizes.push({ page: p, w: vp.width, h: vp.height }) })
  }
  S.pages = sizes.map((s, i) => {
    const overlay = h('div', { class: 'overlay' })
    const wrap = h('div', { class: 'page', data: { page: i + 1 } }, overlay)
    return { n: i + 1, ...s, wrap, overlay, canvas: null, rendered: false, scale: 1, task: null }
  })
  scroll.replaceChildren(...S.pages.map(p => p.wrap))
  buildPdfTools()
  buildStrip()
  layoutPages()
  drawBoxes()
  updateStrip()
  refreshFilterUi()
  renderFilters() // the "page" switch appears once we know there are several pages

  let ticking = false
  const onScroll = () => {
    if (ticking) return
    ticking = true
    raf(() => { ticking = false; onPdfScroll() })
  }
  scroll.addEventListener('scroll', onScroll)
  onCleanup(() => { S.pages.forEach(p => p.task?.cancel()) })
}

function scaleFor (p) {
  const pane = $('#pdfscroll')
  const aw = Math.max(200, pane.clientWidth - 32); const ah = Math.max(200, pane.clientHeight - 32)
  if (S.fit === 'width') return aw / p.w
  if (S.fit === 'page') return Math.min(aw / p.w, ah / p.h)
  return S.zoom
}

/** Size every page box (cheap) and drop drawn canvases; visible pages are then drawn again. */
function layoutPages () {
  if (!S.pages.length) return
  const pane = $('#pdfscroll')
  if (!pane || !pane.clientWidth) return
  const anchor = pane.scrollHeight ? pane.scrollTop / pane.scrollHeight : 0
  for (const p of S.pages) {
    p.scale = scaleFor(p)
    p.wrap.style.width = p.w * p.scale + 'px'
    p.wrap.style.height = p.h * p.scale + 'px'
    release(p)
  }
  pane.scrollTop = anchor * pane.scrollHeight
  const z = $('#zoomInfo'); if (z) z.textContent = Math.round((S.pages[S.curPage - 1]?.scale || 1) * 100) + '%'
  renderVisible()
}

let relayoutTimer
function relayoutSoon () {
  clearTimeout(relayoutTimer)
  relayoutTimer = setTimeout(() => raf(layoutPages), 120)
}

function release (p) {
  p.task?.cancel(); p.task = null
  if (p.canvas) { p.canvas.remove(); p.canvas = null }
  p.rendered = false
}

async function renderPage (p) {
  if (p.rendered) return
  p.rendered = true
  const dpr = window.devicePixelRatio || 1
  const vp = p.page.getViewport({ scale: p.scale * dpr })
  const canvas = h('canvas', {})
  canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height)
  canvas.style.cssText = 'width:100%;height:100%;display:block'
  p.canvas = canvas
  p.wrap.insertBefore(canvas, p.overlay)
  try {
    p.task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport: vp })
    await p.task.promise
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') { p.rendered = false } // a real error: try again later
  }
}

/** Draw the pages near the visible area, and free the ones far away so 100-page files stay light. */
function renderVisible () {
  const pane = $('#pdfscroll')
  if (!pane || !S.pages.length) return
  const pr = pane.getBoundingClientRect(); const margin = 700
  const mid = pr.top + pr.height / 2
  const near = []
  for (const p of S.pages) {
    const r = p.wrap.getBoundingClientRect()
    if (r.bottom > pr.top - margin && r.top < pr.bottom + margin) near.push(p)
  }
  near.forEach(renderPage)
  const drawn = S.pages.filter(p => p.rendered)
  if (drawn.length > 14) {
    const dist = p => { const r = p.wrap.getBoundingClientRect(); return Math.abs((r.top + r.bottom) / 2 - mid) }
    drawn.sort((a, b) => dist(b) - dist(a)).slice(0, drawn.length - 14).forEach(release)
  }
}

function onPdfScroll () {
  const pane = $('#pdfscroll'); if (!pane) return
  const line = pane.getBoundingClientRect().top + pane.clientHeight / 3
  let cur = S.pages.length
  for (const p of S.pages) { if (p.wrap.getBoundingClientRect().bottom > line) { cur = p.n; break } }
  if (cur !== S.curPage) setCurPage(cur)
  renderVisible()
}

function setCurPage (n) {
  S.curPage = n
  const inp = $('#pageInput'); if (inp && document.activeElement !== inp) inp.value = n
  document.querySelectorAll('.pgbtn').forEach(b => b.classList.toggle('on', Number(b.dataset.n) === n))
  $('.pgbtn.on')?.scrollIntoView({ block: 'nearest' })
  const z = $('#zoomInfo'); if (z) z.textContent = Math.round((S.pages[n - 1]?.scale || 1) * 100) + '%'
  const sp = $('#scopePage'); if (sp) sp.textContent = `Page ${n}`
  if (S.scope === 'page') { clearTimeout(setCurPage.t); setCurPage.t = setTimeout(() => { renderList(); applyBoxFilter() }, 150) }
}

function gotoPage (n) {
  const p = S.pages[Math.min(S.pages.length, Math.max(1, n)) - 1]
  const pane = $('#pdfscroll')
  if (!p || !pane) return
  pane.scrollTo({ top: pane.scrollTop + p.wrap.getBoundingClientRect().top - pane.getBoundingClientRect().top - 8, behavior: 'smooth' })
}

// ---- PDF toolbar + page strip

function buildPdfTools () {
  const n = S.pdf.numPages
  const zoom = f => {
    const base = S.pages[S.curPage - 1]?.scale || 1
    S.fit = 'zoom'; S.zoom = Math.min(4, Math.max(0.25, base * f))
    layoutPages()
  }
  const fit = m => { S.fit = m; layoutPages() }
  $('#pdftools').replaceChildren(
    h('button', { class: 'btn small', title: 'Previous page', onclick: () => gotoPage(S.curPage - 1) }, '‹'),
    h('input', {
      id: 'pageInput', class: 'pageinput', type: 'number', min: 1, max: n, value: S.curPage, 'aria-label': 'Page number',
      onchange: e => gotoPage(Number(e.target.value) || 1)
    }),
    h('span', { class: 'muted' }, '/ ' + n),
    h('button', { class: 'btn small', title: 'Next page', onclick: () => gotoPage(S.curPage + 1) }, '›'),
    h('span', { class: 'sep' }),
    h('button', { class: 'btn small issue', title: 'Previous issue (P)', onclick: () => gotoIssue(-1) }, '◀ Issue'),
    h('button', { class: 'btn small issue', title: 'Next issue (N)', onclick: () => gotoIssue(1) }, 'Issue ▶'),
    h('span', { class: 'spacer' }),
    h('button', { class: 'btn small', title: 'Zoom out', onclick: () => zoom(1 / 1.2) }, '−'),
    h('span', { id: 'zoomInfo', class: 'muted' }, '100%'),
    h('button', { class: 'btn small', title: 'Zoom in', onclick: () => zoom(1.2) }, '+'),
    h('button', { class: 'btn small', onclick: () => fit('width') }, 'Fit width'),
    h('button', { class: 'btn small', onclick: () => fit('page') }, 'Fit page'))
}

function buildStrip () {
  const strip = $('#strip')
  if (S.pages.length < 2) { strip.style.display = 'none'; return }
  strip.style.display = ''
  strip.replaceChildren(...S.pages.map(p => h('button', {
    class: 'pgbtn' + (p.n === S.curPage ? ' on' : ''), data: { n: p.n }, title: `Page ${p.n}`,
    onclick: () => gotoPage(p.n)
  }, String(p.n), h('span', { class: 'pgbadge' }))))
}

/** Little badge on each strip button: how many fields on that page need attention (red if any very uncertain). */
function updateStrip () {
  if (!S.pages.length) return
  const per = new Map()
  for (const f of S.fields) {
    if (!needsAttention(f)) continue
    const k = f.page || 1
    const e = per.get(k) || { n: 0, low: false }
    e.n++; e.low = e.low || band(f.confidence) === 'low' || isEmpty(val(f))
    per.set(k, e)
  }
  document.querySelectorAll('.pgbtn').forEach(b => {
    const e = per.get(Number(b.dataset.n))
    const badge = b.querySelector('.pgbadge')
    badge.textContent = e ? String(e.n) : ''
    badge.className = 'pgbadge' + (e ? (e.low ? ' low' : ' mid') : '')
  })
}

// ---------------------------------------------------------------- PDF: boxes

/** One box per located field. Coordinates are fractions (0..1) of the page, so they are percentages. */
function drawBoxes () {
  S.boxes = new Map()
  S.pages.forEach(p => p.overlay.replaceChildren())
  for (const f of S.fields) {
    if (f.x == null || f.w == null || isEmpty(val(f))) continue
    const p = S.pages[(f.page || 1) - 1]
    if (!p) continue
    const box = h('div', {
      class: 'box b-' + band(f.confidence),
      title: `${f.label || f.name}: ${val(f)}  (${pct(f.confidence)})`,
      style: `left:${f.x * 100}%;top:${f.y * 100}%;width:${f.w * 100}%;height:${f.h * 100}%`,
      onclick: () => setActive(f.ID, { reveal: true, list: true, focus: true })
    })
    p.overlay.append(box)
    S.boxes.set(f.ID, box)
  }
  applyBoxFilter()
  if (S.active) S.boxes.get(S.active)?.classList.add('active')
}

/** The list filters decide which boxes are drawn: focus on "Needs attention" and the PDF shows only those. */
function applyBoxFilter () {
  for (const [id, box] of S.boxes) {
    const f = S.byId.get(id)
    box.classList.toggle('hidden', !(f && (f.lineNo === 0 ? visible(f) : cellPasses(f))))
  }
}

// ---------------------------------------------------------------- jumping between issues

const posKey = f => [f.page || 9999, f.y ?? 1, f.x ?? 1]
const cmp = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0 }

function gotoIssue (dir, focus = true) {
  const list = S.fields.filter(needsAttention).sort((a, b) => cmp(posKey(a), posKey(b)))
  if (!list.length) return toast('Nothing needs attention.')
  const anchor = S.byId.get(S.active)
  const from = anchor ? posKey(anchor) : [S.curPage, 0, 0]
  let pick
  if (dir > 0) pick = list.find(f => cmp(posKey(f), from) > 0 && f.ID !== S.active) || list[0]
  else pick = [...list].reverse().find(f => cmp(posKey(f), from) < 0 && f.ID !== S.active) || list[list.length - 1]
  if (S.tab !== 'attention' && !fieldShown(pick)) { S.tab = 'attention'; refreshFilterUi() }
  setActive(pick.ID, { reveal: true, pdf: true, list: true, focus })
}

// ---------------------------------------------------------------- layout: splitter, keys, resize

function setupSplitter () {
  const sp = $('#splitter'); const cols = $('#cols')
  sp.addEventListener('pointerdown', e => {
    sp.setPointerCapture(e.pointerId)
    const move = ev => {
      const r = cols.getBoundingClientRect()
      const w = Math.min(900, Math.max(300, r.right - ev.clientX))
      cols.style.setProperty('--fields-w', w + 'px')
    }
    const up = () => {
      sp.removeEventListener('pointermove', move); sp.removeEventListener('pointerup', up)
      store.set('docx.fieldsWidth', String(parseInt(getComputedStyle(cols).getPropertyValue('--fields-w'), 10) || 440))
      relayoutSoon()
    }
    sp.addEventListener('pointermove', move); sp.addEventListener('pointerup', up)
  })
}

function setupGlobalHandlers () {
  const key = e => {
    if (e.ctrlKey || e.metaKey || e.altKey) return
    const tag = (e.target.tagName || '').toLowerCase()
    if (tag === 'input' || tag === 'textarea') { if (e.key === 'Escape') e.target.blur(); return }
    // N / P only select the next / previous issue (they never type into a field); Enter starts editing it
    if (e.key === 'n' || e.key === 'N') { e.preventDefault(); gotoIssue(1, false) }
    if (e.key === 'p' || e.key === 'P') { e.preventDefault(); gotoIssue(-1, false) }
    if (e.key === 'Enter' && S.active) {
      const input = document.querySelector(`[data-fid="${S.active}"] input`)
      if (input && !input.disabled && tag !== 'button') { e.preventDefault(); input.focus({ preventScroll: true }) }
    }
  }
  const resize = () => relayoutSoon()
  const beforeUnload = e => { if (S.pending.size) { e.preventDefault(); e.returnValue = '' } }
  document.addEventListener('keydown', key)
  window.addEventListener('resize', resize)
  window.addEventListener('beforeunload', beforeUnload)
  onCleanup(() => {
    document.removeEventListener('keydown', key)
    window.removeEventListener('resize', resize)
    window.removeEventListener('beforeunload', beforeUnload)
    clearTimeout(relayoutTimer)
  })
}

// ---------------------------------------------------------------- actions

/** Save = open the document for editing (a draft), write the changed values, activate. */
async function save () {
  if (!S.pending.size) return
  const btn = $('#btnSave'); if (btn) btn.disabled = true
  try {
    await api('POST', `/${docKey(S.id)}/DocumentService.draftEdit`, { PreserveChanges: true })
    for (const [fieldId, p] of S.pending) {
      const body = {}
      if (p.value !== undefined) body.value = p.value === '' ? null : p.value
      if (p.reviewed) body.reviewed = true
      await api('PATCH', `/ExtractedFields(ID=${fieldId},IsActiveEntity=false)`, body)
    }
    await api('POST', `/Documents(ID=${S.id},IsActiveEntity=false)/DocumentService.draftActivate`, {})
  } catch (e) {
    // do not leave a half-finished draft behind
    try { await api('DELETE', `/Documents(ID=${S.id},IsActiveEntity=false)`) } catch { /* nothing to discard */ }
    updateToolbar()
    throw new Error('Saving failed: ' + e.message)
  }
  S.pending.clear()
  await loadDoc()
  renderAll()
  drawBoxes()
  updateStrip()
  toast('Changes saved.')
}

async function submit () {
  const missing = S.header.filter(f => isRequired(f) && isEmpty(val(f)))
  if (missing.length) {
    S.tab = 'attention'; refreshFilterUi(); renderList(); applyBoxFilter()
    document.querySelectorAll('.field').forEach(el => el.classList.add('flag'))
    missing.forEach(f => paint(f))
    setActive(missing[0].ID, { reveal: true, list: true, focus: true })
    return toast('Fill in: ' + missing.map(f => REQUIRED[f.name]).join(', '), true)
  }
  const open = S.fields.filter(needsAttention).length
  if (open && !confirm(`${open} value${open === 1 ? ' still needs' : 's still need'} attention. Submit anyway?`)) return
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
  const changed = S.pending.size || S.doc.status === 'Reviewed'
  if (changed && !confirm('Extracting again replaces the extracted values, including your corrections. Continue?')) return
  try {
    S.pending.clear()
    await api('POST', `/${docKey(S.id)}/DocumentService.extract`, {})
    await loadDoc()
    renderAll()
    drawBoxes()
    updateStrip()
  } catch (e) {
    toast(e.message, true)
  }
}
