/**
 * "Upload documents": several files at once, from a drop, a file picker or a whole folder.
 *
 *   const up = new UploadDialog(appController);   // once
 *   up.open();                                     // empty
 *   up.open(fileList);                             // with files already dropped somewhere else
 *
 * Every file becomes a row: the type (Auto = the classifier decides, or a type picked here, which the server keeps),
 * and what happened to it. Files Document AI cannot read (Word, Excel, ...) or that are too big are listed but
 * skipped. Uploads run one after the other, so a batch never hits Document AI all at the same moment; each upload
 * starts its extraction on the server, as before. A file that is already in the app is not saved again.
 */
sap.ui.define([
  "sap/ui/core/Fragment",
  "sap/ui/model/json/JSONModel",
  "sap/m/MessageToast",
  "../model/api"
], function (Fragment, JSONModel, MessageToast, api) {
  "use strict";

  const TYPE_NAME = { invoice: "Invoice", purchaseOrder: "Purchase order", paymentAdvice: "Payment advice" };
  const EXT_BY_MIME = { "application/pdf": "PDF", "image/jpeg": "JPG", "image/png": "PNG", "image/tiff": "TIFF" };

  function size(n) {
    if (n < 1024) { return n + " B"; }
    if (n < 1024 * 1024) { return Math.round(n / 1024) + " KB"; }
    return (n / 1024 / 1024).toFixed(1) + " MB";
  }

  function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }

  /** Everything in a dropped folder (Chrome, Edge, Firefox, Safari: webkitGetAsEntry). */
  function readEntry(entry, path, out) {
    return new Promise(function (resolve) {
      if (!entry) { resolve(); return; }
      if (entry.isFile) {
        entry.file(function (f) { f._path = path; out.push(f); resolve(); }, function () { resolve(); });
        return;
      }
      if (entry.isDirectory) {
        const reader = entry.createReader();
        const all = [];
        const more = function () {
          reader.readEntries(function (batch) {
            if (!batch.length) {
              Promise.all(all.map(function (e) { return readEntry(e, path + entry.name + "/", out); })).then(resolve);
              return;
            }
            Array.prototype.push.apply(all, batch);
            more();   // readEntries returns at most 100 at a time
          }, function () { resolve(); });
        };
        more();
        return;
      }
      resolve();
    });
  }

  function UploadDialog(app) {
    this._app = app;
    this._view = app.getView();
    this._types = { mimeTypes: api.DEFAULT_FILE_TYPES.slice(), maxMb: 20, source: "default" };
    this._model = new JSONModel(this._empty());
    this._typesLoaded = api.uploadTypes().then((t) => { this._types = t; this._refresh(); });
  }

  UploadDialog.prototype = {

    _empty: function () {
      return { files: [], allType: "", running: false, canStart: false, startText: "Upload and extract", title: "Files", hint: "" };
    },

    open: async function (files) {
      if (!this._dialog) {
        this._dialog = await Fragment.load({ id: this._view.getId() + "--upload", name: "doccap.ui5.view.UploadDialog", controller: this });
        this._dialog.setModel(this._model, "up");
        this._view.addDependent(this._dialog);
        const zone = Fragment.byId(this._view.getId() + "--upload", "dropZone");
        zone.addEventDelegate({ onAfterRendering: () => this._wireDrop(zone.getDomRef()) });
      }
      if (!this._model.getProperty("/running") && this._finished()) { this._model.setData(this._empty()); }
      this._dialog.open();
      await this._typesLoaded.catch(function () {});
      this._refresh();
      if (files && files.length) { this.add(files); }
    },

    /** true when nothing in the list is still waiting (so a new open starts with an empty list) */
    _finished: function () {
      const rows = this._model.getProperty("/files");
      return rows.length > 0 && !rows.some((r) => r.state === "ready");
    },

    _wireDrop: function (el) {
      if (!el || el._docaiWired) { return; }
      el._docaiWired = true;
      const stop = function (e) { e.preventDefault(); e.stopPropagation(); };
      el.addEventListener("dragover", function (e) { stop(e); el.classList.add("docaiDropOver"); });
      el.addEventListener("dragleave", function () { el.classList.remove("docaiDropOver"); });
      el.addEventListener("drop", (e) => {
        stop(e);
        el.classList.remove("docaiDropOver");
        if (!this._model.getProperty("/running")) { this.addFromDrop(e.dataTransfer); }
      });
    },

    /**
     * Files and folders from a drop. Call it inside the drop event: the browser empties dataTransfer as soon as the
     * event is over, so what it holds is copied first (folder entries and plain files), then read.
     */
    addFromDrop: function (dt) {
      const snap = UploadDialog.snapshot(dt);
      return this.addSnapshot(snap);
    },

    addSnapshot: async function (snap) {
      if (snap.entries.length && snap.entries.every(Boolean)) {
        const out = [];
        await Promise.all(snap.entries.map(function (en) { return readEntry(en, "", out); }));
        this.add(out);
      } else {
        this.add(snap.files);
      }
    },

    _accept: function () {
      const mimes = this._types.mimeTypes;
      const exts = { "application/pdf": ".pdf", "image/jpeg": ".jpg,.jpeg", "image/png": ".png", "image/tiff": ".tif,.tiff" };
      return mimes.concat(mimes.map(function (m) { return exts[m] || ""; }).filter(Boolean)).join(",");
    },

    _pick: function (folder) {
      const input = document.createElement("input");
      input.type = "file";
      input.multiple = true;
      if (folder) { input.webkitdirectory = true; } else { input.accept = this._accept(); }
      input.onchange = () => { this.add(input.files || []); };
      input.click();
    },

    onChooseFiles: function () { this._pick(false); },
    onChooseFolder: function () { this._pick(true); },

    /** Adds files to the list: readable ones ready to go, the rest listed with the reason they are skipped. */
    add: function (list) {
      const rows = this._model.getProperty("/files").slice();
      const have = new Set(rows.map((r) => r.key));
      const allType = this._model.getProperty("/allType");
      const maxBytes = this._types.maxMb * 1024 * 1024;
      Array.prototype.forEach.call(list, (file) => {
        if (!file || /^\./.test(file.name)) { return; }                        // .DS_Store and other hidden files
        const key = (file._path || file.webkitRelativePath || "") + file.name + "|" + file.size + "|" + file.lastModified;
        if (have.has(key)) { return; }
        have.add(key);
        const mime = api.mimeOf(file);
        const readable = this._types.mimeTypes.indexOf(mime) >= 0;
        const row = {
          key: key,
          file: file,
          name: file.name,
          detail: [EXT_BY_MIME[mime] || (file.name.split(".").pop() || "").toUpperCase(), size(file.size),
            (file._path || (file.webkitRelativePath || "").replace(/[^/]*$/, "")) || ""].filter(Boolean).join(" · "),
          icon: mime === "application/pdf" ? "sap-icon://pdf-attachment" : (mime.indexOf("image/") === 0 ? "sap-icon://attachment-photo" : "sap-icon://document"),
          type: allType,
          state: "ready",
          statusText: "Ready",
          statusState: "None",
          statusIcon: "",
          linkText: "",
          linkId: null
        };
        if (!readable) {
          this._set(row, "skipped", "Can't be read: send a PDF or a picture", "Warning", "sap-icon://alert");
        } else if (file.size === 0) {
          this._set(row, "skipped", "Empty file", "Warning", "sap-icon://alert");
        } else if (file.size > maxBytes) {
          this._set(row, "skipped", "Larger than " + this._types.maxMb + " MB", "Warning", "sap-icon://alert");
        }
        rows.push(row);
      });
      // ready files first, skipped ones at the bottom
      rows.sort(function (a, b) { return (a.state === "skipped") - (b.state === "skipped"); });
      this._model.setProperty("/files", rows);
      this._refresh();
    },

    _set: function (row, state, text, valueState, icon) {
      row.state = state;
      row.statusText = text;
      row.statusState = valueState || "None";
      row.statusIcon = icon || "";
    },

    _refresh: function () {
      const m = this._model;
      const rows = m.getProperty("/files");
      const ready = rows.filter((r) => r.state === "ready").length;
      const skipped = rows.filter((r) => r.state === "skipped").length;
      const kinds = this._types.mimeTypes.map(function (t) { return EXT_BY_MIME[t] || t.split("/")[1].toUpperCase(); });
      m.setProperty("/hint", kinds.join(", ") + " · up to " + this._types.maxMb + " MB each");
      m.setProperty("/title", rows.length
        ? plural(rows.length, "file", "files") + (skipped ? " (" + skipped + " can't be uploaded)" : "")
        : "Files");
      m.setProperty("/canStart", ready > 0 && !m.getProperty("/running"));
      m.setProperty("/startText", ready ? "Upload and extract " + plural(ready, "file", "files") : "Upload and extract");
    },

    onAllType: function () {
      const t = this._model.getProperty("/allType");
      const rows = this._model.getProperty("/files");
      rows.forEach(function (r) { if (r.state === "ready") { r.type = t; } });
      this._model.setProperty("/files", rows);
    },

    onRemove: function (e) {
      const row = e.getSource().getBindingContext("up").getObject();
      this._model.setProperty("/files", this._model.getProperty("/files").filter(function (r) { return r !== row; }));
      this._refresh();
    },

    onOpenRow: function (e) {
      const row = e.getSource().getBindingContext("up").getObject();
      if (!row.linkId) { return; }
      this._dialog.close();
      this._app.getOwnerComponent().getRouter().navTo("review", { docId: row.linkId });
    },

    onStart: async function () {
      const m = this._model;
      const rows = m.getProperty("/files");
      const todo = rows.filter((r) => r.state === "ready");
      if (!todo.length) { return; }
      m.setProperty("/running", true);
      this._refresh();
      let started = 0;
      let duplicates = 0;
      let failed = 0;
      for (let i = 0; i < todo.length; i++) {
        const row = todo[i];
        this._set(row, "uploading", "Uploading… (" + (i + 1) + " of " + todo.length + ")", "Information", "sap-icon://upload");
        m.refresh(true);
        try {
          const doc = await api.upload(row.file, "", row.type || "");
          this._set(row, "started", row.type ? "Extracting as " + TYPE_NAME[row.type].toLowerCase() : "Extracting", "Success", "sap-icon://accept");
          row.linkText = "Open";
          row.linkId = doc.id;
          started++;
          this._app.markStarted(doc.id);
        } catch (err) {
          if (err.duplicate) {
            this._set(row, "duplicate", "Already uploaded", "Warning", "sap-icon://copy");
            row.linkText = err.original ? "Open the existing one" : "";
            row.linkId = err.original ? err.original.id : null;
            duplicates++;
          } else {
            this._set(row, "failed", "Failed: " + err.message, "Error", "sap-icon://error");
            failed++;
          }
        }
        m.refresh(true);
      }
      m.setProperty("/running", false);
      this._refresh();
      this._app.getOwnerComponent().getEventBus().publish("doccap", "docsChanged");
      if (api.isMock) { setTimeout(() => this._app.getOwnerComponent().getEventBus().publish("doccap", "docsChanged"), 4500); }

      // one file, as before: go straight to its review screen
      if (todo.length === 1 && started === 1) {
        this._dialog.close();
        this._app.getOwnerComponent().getRouter().navTo("review", { docId: todo[0].linkId });
        return;
      }
      MessageToast.show([
        started ? plural(started, "file is", "files are") + " being extracted" : "",
        duplicates ? plural(duplicates, "was", "were") + " already uploaded" : "",
        failed ? failed + " failed" : ""
      ].filter(Boolean).join(", ") + ".");
    },

    onClose: function () { this._dialog.close(); },

    onAfterClose: function () {
      // keep the list while uploads run (the dialog can be reopened); clear it once everything is done
      if (!this._model.getProperty("/running") && this._finished()) { this._model.setData(this._empty()); }
    },

    destroy: function () { if (this._dialog) { this._dialog.destroy(); } }
  };

  /** What a drop holds, copied while the drop event is still running. */
  UploadDialog.snapshot = function (dt) {
    const items = Array.prototype.slice.call((dt && dt.items) || []).filter(function (it) { return it.kind === "file"; });
    return {
      entries: items.map(function (it) { return it.webkitGetAsEntry ? it.webkitGetAsEntry() : null; }),
      files: Array.prototype.slice.call((dt && dt.files) || [])
    };
  };

  return UploadDialog;
});
