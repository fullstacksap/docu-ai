"""DOX "replay" data for the Grow sample PDFs: what Document Information Extraction would return for each file.

With DOX_MODE=replay the app uses these instead of calling DOX (srv/lib/dox.js), so the whole flow up to SAP Grow
can be tested when the DOX quota is used up. Field names and value formats follow the SAP DOX schemas; the boxes
(where each value sits on the page) are measured from the PDFs, so the review screen highlights the right spot.

Run from the folder with make_samples.py:  python make_replay.py <folder with the PDFs> <output folder>
"""
import json
import os
import sys
import tempfile
import pdfplumber
import make_samples as ms

PDF_DIR = sys.argv[1] if len(sys.argv) > 1 else os.path.join(os.path.dirname(__file__), 'out')
OUT = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(__file__), 'dox-replay')
os.makedirs(OUT, exist_ok=True)


def words_of(pdf_path):
    with pdfplumber.open(pdf_path) as pdf:
        page = pdf.pages[0]
        return page.width, page.height, page.extract_words(keep_blank_chars=False, use_text_flow=True)


def find(geo, text, after=None, row=None):
    """Normalised box {x,y,w,h} of the first run of words that reads `text` (ignoring case), optionally below
    y=after, or on the same line as the label `row` (e.g. the total next to "Total (MYR)")."""
    W, H, words = geo
    want = text.split()
    line = None
    if row:
        lb = find(geo, row)
        if not lb:
            return None
        line = lb['y'] * H
    for i in range(len(words)):
        if after is not None and words[i]['top'] / H < after:
            continue
        if line is not None and abs(words[i]['top'] - line) > 4:
            continue
        run = words[i:i + len(want)]
        if len(run) == len(want) and all(w['text'].strip(',').lower() == t.strip(',').lower() for w, t in zip(run, want)):
            x0 = min(w['x0'] for w in run); x1 = max(w['x1'] for w in run)
            t0 = min(w['top'] for w in run); b1 = max(w['bottom'] for w in run)
            return {'x': round(x0 / W, 4), 'y': round(t0 / H, 4), 'w': round((x1 - x0) / W, 4), 'h': round((b1 - t0) / H, 4)}
    return None


def field(geo, name, value, printed=None, conf=0.95, ftype='string', category='simple', after=None, row=None):
    box = find(geo, printed if printed is not None else str(value), after, row) if geo else None
    return {'name': name, 'category': category, 'value': value, 'rawValue': printed if printed is not None else str(value),
            'type': ftype, 'page': 1, 'confidence': conf, 'coordinates': box}


def num(geo, name, n, conf=0.95, category='simple', after=None, row=None):
    return field(geo, name, round(n, 2), ms.money(n), conf, 'number', category, after, row)


def job(file_name, doc_type, header, lines):
    return {'id': 'REPLAY-' + file_name, 'status': 'DONE', 'fileName': file_name, 'fileType': 'PDF', 'documentType': doc_type,
            'extraction': {'headerFields': header, 'lineItems': lines}}


def iso(d):
    import datetime
    return datetime.datetime.strptime(d, '%d %b %Y').strftime('%Y-%m-%d')


def invoice(file_name, geo, sup, number, date, po, lines, due, conf=0.95):
    net = sum(q * p for _, _, q, _, p in lines)
    c = lambda k=0: round(max(0.5, conf - k), 2)
    header = [
        field(geo, 'documentNumber', number, conf=c()),
        field(geo, 'documentDate', iso(date), date, c(), 'date'),
        field(geo, 'dueDate', iso(due), due, c(0.05), 'date'),
        field(geo, 'purchaseOrderNumber', po, conf=c()),
        field(geo, 'senderName', sup['name'], conf=c()),
        field(geo, 'senderBankAccount', sup['bank'].split(': ')[1].split(' (')[0], conf=c(0.1)),
        field(geo, 'currencyCode', 'MYR', conf=c()),
        num(geo, 'netAmount', net, c(), row=sup.get('netLabel', 'Subtotal')),
        field(geo, 'taxAmount', 0, '0.00', c(0.05), 'number', row=sup.get('taxLabel', 'SST 0%')),
        num(geo, 'grossAmount', net, c(), row=sup.get('grossLabel', 'Total (MYR)')),
    ]
    rows = []
    for code, desc, q, uom, p in lines:
        rows.append([
            field(geo, 'materialNumber', code, conf=c(), category='lineItem'),
            field(geo, 'description', desc, desc, c(), category='lineItem'),
            field(geo, 'quantity', q, None, c(), 'number', 'lineItem'),
            field(geo, 'unitOfMeasure', uom, conf=c(0.05), category='lineItem'),
            num(geo, 'unitPrice', p, c(), 'lineItem'),
            num(geo, 'netAmount', q * p, c(), 'lineItem'),
        ])
        # the quantity box: printed as "5" (layout A) or "5 PC" (layout B)
        rows[-1][2]['coordinates'] = find(geo, f'{q:g} {uom}') or find(geo, f'{q:g}', 0.3) if geo else None
    return job(file_name, 'invoice', header, rows)


def pdf(name):
    return os.path.join(PDF_DIR, name)


def main():
    out = {}
    TG11, TG12 = ms.TG0011, ms.TG0012
    s1 = ms.SUPPLIER_1
    edi = dict(ms.SUPPLIER_EDI, netLabel='Net amount', taxLabel='Tax (L0, 0%)', grossLabel='Invoice total MYR')

    f = '01-invoice-DMS1-clean-PO4500000174'
    out[f] = invoice(f + '.pdf', words_of(pdf(f + '.pdf')), s1, 'DMS1-INV-26-1021', '21 Oct 2026', '4500000174',
                     [('TG0011', TG11, 1, 'PC', 980.00)], '20 Nov 2026')
    f = '02-invoice-DMS1-two-lines-PO4500000175'
    out[f] = invoice(f + '.pdf', words_of(pdf(f + '.pdf')), s1, 'DMS1-INV-26-1022', '22 Oct 2026', '4500000175',
                     [('TG0011', TG11, 5, 'PC', 980.00), ('TG0012', TG12, 4, 'PC', 120.00)], '21 Nov 2026')
    f = '02b-invoice-DMS1-item20-only-PO4500000175'
    out[f] = invoice(f + '.pdf', words_of(pdf(f + '.pdf')), s1, 'DMS1-INV-26-1023', '22 Oct 2026', '4500000175',
                     [('TG0012', TG12, 4, 'PC', 120.00)], '21 Nov 2026')
    f = '03-invoice-EDI-other-layout-PO4500000171'
    out[f] = invoice(f + '.pdf', words_of(pdf(f + '.pdf')), edi, 'SMY/2026/00871', '23 Oct 2026', '4500000171',
                     [('TG0011', TG11, 1, 'PC', 100.00)], '22 Nov 2026')
    f = '04-invoice-EDI-name-variant-PO4500000172'
    out[f] = invoice(f + '.pdf', words_of(pdf(f + '.pdf')), dict(edi, name='Supplier Malaysia (EDI) Sdn. Bhd.'),
                     'SMY/2026/00872', '23 Oct 2026', '4500000172', [('TG0011', TG11, 1, 'PC', 100.00)], '22 Nov 2026')
    # the scan has no text: boxes come from the same document drawn as text (same layout, before the scan effect)
    f = '05-invoice-EDI-scanned-PO4500000158'
    tmp = os.path.join(tempfile.mkdtemp(), 'src.pdf')
    ms.invoice_edi(tmp, 'SMY/2026/00815', '16 Oct 2026', '4500000158', [('TG0011', TG11, 1, 'PC', 100.00)], '15 Nov 2026')
    out[f] = invoice(f + '.pdf', words_of(tmp), edi, 'SMY/2026/00815', '16 Oct 2026', '4500000158',
                     [('TG0011', TG11, 1, 'PC', 100.00)], '15 Nov 2026', conf=0.82)
    f = '06-invoice-DMS1-resent-duplicate-of-01'
    out[f] = invoice(f + '.pdf', words_of(pdf(f + '.pdf')), s1, 'DMS1-INV-26-1021', '21 Oct 2026', '4500000174',
                     [('TG0011', TG11, 1, 'PC', 980.00)], '20 Nov 2026')

    # 07 customer purchase order (sender = the customer)
    f = '07-purchase-order-Customer1-DMC1-PO-2610-018'
    g = words_of(pdf(f + '.pdf'))
    lines = [('TG11', 'Trading Good 11', 10, 'PC', 78.98), ('TG12', 'Trading Good 12, Reorder Point', 5, 'PC', 78.98),
             ('', 'Aluminium Sheet', 20, 'KG', 100.00)]
    net = sum(q * p for _, _, q, _, p in lines)
    header = [field(g, 'documentNumber', 'DMC1-PO-2610-018'), field(g, 'documentDate', '2026-10-27', '27 Oct 2026', 0.95, 'date'),
              field(g, 'deliveryDate', '2026-11-05', '05 Nov 2026', 0.93, 'date'), field(g, 'senderName', ms.CUSTOMER_1['name']),
              field(g, 'currencyCode', 'MYR'), field(g, 'paymentTerms', '30 days', conf=0.9),
              num(g, 'netAmount', net, 0.95, row='Subtotal'), num(g, 'grossAmount', net, 0.95, row='Total (MYR)'),
              field(g, 'shipToName', ms.CUSTOMER_1['name'] + ' - Warehouse', ms.CUSTOMER_1['name'] + ' - Warehouse', 0.9)]
    rows = []
    for i, (code, desc, q, uom, p) in enumerate(lines, 1):
        r = [field(g, 'itemNumber', str(i), conf=0.9, category='lineItem'),
             field(g, 'description', desc, desc, 0.95, category='lineItem'),
             field(g, 'quantity', q, None, 0.95, 'number', 'lineItem'),
             field(g, 'unitOfMeasure', uom, conf=0.9, category='lineItem'),
             num(g, 'unitPrice', p, 0.95, 'lineItem'), num(g, 'netAmount', q * p, 0.95, 'lineItem')]
        if code:
            r.insert(1, field(g, 'materialNumber', code, conf=0.95, category='lineItem'))
        rows.append(r)
    out[f] = job(f + '.pdf', 'purchaseOrder', header, rows)

    # 08 payment advice (sender = the paying customer; lines = our invoices it pays)
    f = '08-payment-advice-Customer1-RA-261027-01'
    g = words_of(pdf(f + '.pdf'))
    items = [('90000019', '12 Jan 2026', 192.50), ('90000022', '06 Apr 2026', 12070.00), ('90000023', '06 Apr 2026', 6035.00)]
    total = sum(a for *_, a in items)
    header = [field(g, 'documentNumber', 'RA-261027-01'), field(g, 'documentDate', '2026-10-27', '27 Oct 2026', 0.95, 'date'),
              field(g, 'senderName', ms.CUSTOMER_1['name']), num(g, 'grossAmount', total, 0.96, row='Total paid (MYR)'),
              field(g, 'currencyCode', 'MYR')]
    rows = [[field(g, 'documentNumber', n, conf=0.96, category='lineItem'),
             field(g, 'documentDate', iso(d), d, 0.94, 'date', 'lineItem'),
             num(g, 'netAmount', a, 0.95, 'lineItem', after=0.3),
             field(g, 'discountAmount', 0, '0.00', 0.9, 'number', 'lineItem')] for n, d, a in items]
    out[f] = job(f + '.pdf', 'paymentAdvice', header, rows)

    for name, j in out.items():
        missing = [fl['name'] for fl in j['extraction']['headerFields'] if not fl['coordinates']]
        with open(os.path.join(OUT, name + '.json'), 'w') as fh:
            json.dump(j, fh, indent=1)
        print(name, '· header fields without a box:', missing or 'none')


if __name__ == '__main__':
    main()
