/**
 * Answer text -> safe HTML, for the Ask AI page.
 *
 * Cheap models answer in Markdown (bold, lists, tables). This turns the part we support into HTML.
 * Safety: the text is escaped FIRST, and the only tags in the result are the ones written in this file,
 * so nothing the AI (or a document it read) wrote can become markup or a script.
 *
 * Supported: paragraphs, # headings, - / * / 1. lists, | tables |, ``` code ```, **bold**, *italic*, `code`,
 * and [doc:<id>] (or a bare document id) as a link to the review page.
 */
sap.ui.define([], function () {
  "use strict";

  const ID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function inline(escaped, labels) {
    const link = (id) => {
      const label = labels[id.toLowerCase()] || "document";
      return '<a class="docaiCite" href="#/review/' + id + '">' + label + "</a>"; // label is already escaped
    };
    return escaped
      .replace(/`([^`\n]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
      .replace(/(^|[\s(])\*([^*\s][^*\n]*?)\*(?=[\s).,;:!?]|$)/g, "$1<em>$2</em>")
      .replace(new RegExp("\\[doc:(" + ID + ")\\]", "gi"), (m, id) => link(id))
      .replace(new RegExp("(^|[^/>\"\\w-])(" + ID + ")(?![\\w-])", "gi"), (m, pre, id) => pre + link(id));
  }

  const isRow = (l) => /^\s*\|.*\|\s*$/.test(l);
  const isSeparator = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l) && l.indexOf("-") > -1;
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const looksNumeric = (c) => /^[-+(]?[A-Za-z$€£¥]{0,3}\s?[\d.,\s]+%?[)]?(\s?[A-Z]{3})?$/.test(c) && /\d/.test(c);

  /**
   * @param {string} text       what the AI wrote
   * @param {Array}  citations  [{documentId, label}] so a document id can show its file name
   * @returns {string} HTML, wrapped in <div class="docaiMd">
   */
  function render(text, citations) {
    const labels = {};
    (citations || []).forEach((c) => { labels[String(c.documentId).toLowerCase()] = escapeHtml(c.label); });

    const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (/^\s*$/.test(line)) { i++; continue; }

      // fenced code
      if (/^\s*```/.test(line)) {
        const code = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) { code.push(lines[i]); i++; }
        i++;
        out.push("<pre><code>" + escapeHtml(code.join("\n")) + "</code></pre>");
        continue;
      }

      // table: a row, then a separator row
      if (isRow(line) && i + 1 < lines.length && isSeparator(lines[i + 1])) {
        const head = cells(line);
        i += 2;
        const body = [];
        while (i < lines.length && isRow(lines[i])) { body.push(cells(lines[i])); i++; }
        let html = '<div class="docaiTableWrap"><table class="docaiTable"><thead><tr>' +
          head.map((c) => "<th>" + inline(escapeHtml(c), labels) + "</th>").join("") + "</tr></thead><tbody>";
        body.forEach((r) => {
          html += "<tr>" + head.map((_, k) => {
            const c = r[k] === undefined ? "" : r[k];
            return "<td" + (looksNumeric(c) ? ' class="num"' : "") + ">" + inline(escapeHtml(c), labels) + "</td>";
          }).join("") + "</tr>";
        });
        out.push(html + "</tbody></table></div>");
        continue;
      }

      // heading
      const h = /^(#{1,4})\s+(.*)$/.exec(line);
      if (h) {
        out.push("<h" + (h[1].length + 2) + ">" + inline(escapeHtml(h[2]), labels) + "</h" + (h[1].length + 2) + ">");
        i++;
        continue;
      }

      // list
      const ul = /^\s*[-*•]\s+/.test(line);
      const ol = /^\s*\d+[.)]\s+/.test(line);
      if (ul || ol) {
        const re = ul ? /^\s*[-*•]\s+(.*)$/ : /^\s*\d+[.)]\s+(.*)$/;
        const items = [];
        while (i < lines.length && re.test(lines[i])) { items.push(re.exec(lines[i])[1]); i++; }
        const tag = ul ? "ul" : "ol";
        out.push("<" + tag + ">" + items.map((t) => "<li>" + inline(escapeHtml(t), labels) + "</li>").join("") + "</" + tag + ">");
        continue;
      }

      // paragraph: until a blank line or the start of another block
      const para = [];
      while (i < lines.length && !/^\s*$/.test(lines[i]) && !/^\s*```/.test(lines[i]) && !/^#{1,4}\s/.test(lines[i]) &&
             !/^\s*([-*•]|\d+[.)])\s+/.test(lines[i]) && !(isRow(lines[i]) && i + 1 < lines.length && isSeparator(lines[i + 1]))) {
        para.push(lines[i]);
        i++;
      }
      out.push("<p>" + inline(escapeHtml(para.join("\n")), labels).replace(/\n/g, "<br>") + "</p>");
    }

    return '<div class="docaiMd">' + out.join("") + "</div>";
  }

  /** A plain message the user typed: escaped, line breaks kept. */
  function plain(text) {
    return '<div class="docaiMd"><p>' + escapeHtml(text).replace(/\r?\n/g, "<br>") + "</p></div>";
  }

  return { render: render, plain: plain, escapeHtml: escapeHtml };
});
