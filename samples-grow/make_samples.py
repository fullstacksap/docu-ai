"""Sample documents for the Docu AI demo, matching master data in the SAP Grow tenant (company code 5410).

Supplier, customer, PO, material, billing document numbers and prices are the real Grow values.
Company names of the sellers/buyers that do not exist in SAP, addresses, registration and bank numbers are fictional.
"""
import os
import subprocess
import random
from reportlab.lib.pagesizes import A4
from reportlab.lib import colors
from reportlab.pdfgen import canvas
from reportlab.pdfbase import pdfmetrics
from reportlab.pdfbase.ttfonts import TTFont

OUT = os.path.join(os.path.dirname(__file__), 'out')
os.makedirs(OUT, exist_ok=True)
W, H = A4
M = 18 * 2.83  # 18 mm margin

pdfmetrics.registerFont(TTFont('Sans', '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf'))
pdfmetrics.registerFont(TTFont('Sans-Bold', '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'))
pdfmetrics.registerFont(TTFont('Serif', '/usr/share/fonts/truetype/dejavu/DejaVuSerif.ttf'))
pdfmetrics.registerFont(TTFont('Serif-Bold', '/usr/share/fonts/truetype/dejavu/DejaVuSerif-Bold.ttf'))

# Our company (the one receiving supplier invoices, and selling to customers). Fictional name; SAP company code 5410.
US = {
    'name': 'Mutiara Hypermarket Sdn Bhd',
    'lines': ['(SAP company code 5410)', 'Lot 12, Jalan Perusahaan 3', 'Taman Industri Bukit Raja', '41050 Klang, Selangor'],
    'reg': 'Reg. No. 201501012345 (1134567-A)',
}

SUPPLIER_1 = {  # Grow supplier 54300001
    'name': 'Domestic MY Supplier 1',
    'lines': ['No. 8, Jalan SS 13/3', 'Subang Jaya Industrial Estate', '47500 Subang Jaya, Selangor', 'Tel: +60 3-5631 2200'],
    'reg': 'Reg. No. 200801004321 (812345-K)', 'sst': 'SST No: B16-1808-32000111',
    'bank': 'Bank account: 5140 2201 7788 (MYR)',
}
SUPPLIER_EDI = {  # Grow supplier 54100088
    'name': 'Supplier MY (EDI)',
    'lines': ['Unit 3A-07, Menara Tekno', 'Jalan Teknokrat 5, Cyberjaya', '63000 Sepang, Selangor', 'accounts@supplier-my-edi.example'],
    'reg': 'Reg. No. 201201033210 (1001234-T)', 'sst': 'SST No: W10-1904-31000222',
    'bank': 'Bank account: 8801 4423 0019 (MYR)',
}
CUSTOMER_1 = {  # Grow customer 54100001
    'name': 'Domestic MY Customer 1',
    'lines': ['22, Jalan Tandang 51/205A', 'Seksyen 51, 46050 Petaling Jaya', 'Selangor Darul Ehsan', 'purchasing@customer-1.example'],
    'reg': 'Reg. No. 199701020202 (434343-W)',
}

TG0011 = 'Trading Good 0011, PD, Regular Proc.'
TG0012 = 'Trading Good 0012, Reorder Point, Regular Proc.'


def money(n):
    return f'{n:,.2f}'


class Doc:
    def __init__(self, path, accent, font='Sans'):
        self.c = canvas.Canvas(path, pagesize=A4)
        self.accent = colors.HexColor(accent)
        self.f, self.fb = font, font + '-Bold'
        self.c.setTitle(os.path.basename(path))
        self.c.setAuthor('Docu AI demo samples')

    def text(self, x, y, s, size=9, bold=False, color=colors.black, align='left'):
        c = self.c
        c.setFont(self.fb if bold else self.f, size)
        c.setFillColor(color)
        if align == 'right':
            c.drawRightString(x, y, s)
        elif align == 'center':
            c.drawCentredString(x, y, s)
        else:
            c.drawString(x, y, s)

    def block(self, x, y, title, party, size=8.5, lead=11.5):
        if title:
            self.text(x, y, title, 7.5, True, colors.HexColor('#666666'))
            y -= lead
        self.text(x, y, party['name'], size + 1, True)
        y -= lead
        for line in party['lines']:
            self.text(x, y, line, size)
            y -= lead
        return y

    def table(self, y, cols, rows, widths, aligns, head_fill=None, grid=False):
        c = self.c
        x0 = M
        total = W - 2 * M
        xs = [x0]
        for w in widths:
            xs.append(xs[-1] + w * total)
        rh = 18
        c.setFillColor(head_fill or self.accent)
        c.rect(x0, y - rh + 5, total, rh, stroke=0, fill=1)
        for i, h in enumerate(cols):
            self._cell(xs, i, y - 8, h, aligns[i], True, colors.white)
        y -= rh
        for r in rows:
            for i, v in enumerate(r):
                self._cell(xs, i, y - 8, v, aligns[i], False, colors.black)
            c.setStrokeColor(colors.HexColor('#cccccc'))
            c.setLineWidth(0.5)
            c.line(x0, y - rh + 5, x0 + total, y - rh + 5)
            y -= rh
        if grid:
            c.setStrokeColor(colors.HexColor('#999999'))
            for x in xs:
                c.line(x, y + 5, x, y + 5 + rh * (len(rows) + 1))
            c.rect(x0, y + 5, total, rh * (len(rows) + 1), stroke=1, fill=0)
        return y

    def _cell(self, xs, i, y, v, align, bold, color):
        pad = 5
        if align == 'right':
            self.text(xs[i + 1] - pad, y, v, 8.5, bold, color, 'right')
        elif align == 'center':
            self.text((xs[i] + xs[i + 1]) / 2, y, v, 8.5, bold, color, 'center')
        else:
            self.text(xs[i] + pad, y, v, 8.5, bold, color)

    def totals(self, y, pairs, width=200):
        x1 = W - M
        x0 = x1 - width
        for i, (k, v) in enumerate(pairs):
            last = i == len(pairs) - 1
            if last:
                self.c.setFillColor(colors.HexColor('#f1f1f1'))
                self.c.rect(x0, y - 6, width, 18, stroke=0, fill=1)
            self.text(x0 + 6, y, k, 9, last)
            self.text(x1 - 6, y, v, 9, last, align='right')
            y -= 18
        return y

    def footer(self, s):
        self.c.setStrokeColor(colors.HexColor('#cccccc'))
        self.c.line(M, 52, W - M, 52)
        self.text(W / 2, 40, s, 7, False, colors.HexColor('#777777'), 'center')

    def save(self):
        self.c.showPage()
        self.c.save()


# ------------------------------------------------------------------ supplier invoices, layout A (Domestic MY Supplier 1)
def invoice_supplier1(path, number, date, po, po_date, lines, due, stamp=None):
    d = Doc(path, '#1f4e79')
    c = d.c
    c.setFillColor(d.accent)
    c.rect(0, H - 92, W, 92, stroke=0, fill=1)
    d.text(M, H - 46, SUPPLIER_1['name'].upper(), 17, True, colors.white)
    d.text(M, H - 62, SUPPLIER_1['reg'] + '   ·   ' + SUPPLIER_1['sst'], 7.5, False, colors.HexColor('#dbe7f3'))
    d.text(M, H - 74, ' · '.join(SUPPLIER_1['lines'][:3]), 7.5, False, colors.HexColor('#dbe7f3'))
    d.text(W - M, H - 50, 'TAX INVOICE', 20, True, colors.white, 'right')

    y = H - 125
    d.block(M, y, 'BILL TO', US)
    meta = [('Invoice No.', number), ('Invoice Date', date), ('Your PO No.', po), ('PO Date', po_date),
            ('Payment Terms', '30 days net'), ('Due Date', due), ('Currency', 'MYR')]
    yy = y
    for k, v in meta:
        d.text(W - M - 175, yy, k, 8.5, False, colors.HexColor('#555555'))
        d.text(W - M, yy, v, 8.5, True, align='right')
        yy -= 13

    y = min(yy, y - 80) - 20
    rows = []
    net = 0
    for i, (code, desc, qty, uom, price) in enumerate(lines, 1):
        amt = qty * price
        net += amt
        rows.append([str(i), code, desc, f'{qty:g}', uom, money(price), money(amt)])
    y = d.table(y, ['No.', 'Item Code', 'Description', 'Qty', 'UOM', 'Unit Price', 'Amount (MYR)'], rows,
                [0.06, 0.12, 0.38, 0.08, 0.08, 0.13, 0.15], ['center', 'left', 'left', 'right', 'center', 'right', 'right'])
    y -= 14
    y = d.totals(y, [('Subtotal', money(net)), ('SST 0% (tax code L0)', '0.00'), ('Total (MYR)', money(net))])
    y -= 10
    d.text(M, y, 'Amount in words: Ringgit Malaysia ' + words(net) + ' only', 8, False, colors.HexColor('#333333'))
    y -= 26
    d.text(M, y, 'Payment details', 8.5, True)
    d.text(M, y - 13, SUPPLIER_1['bank'] + '   ·   Please quote the invoice number with your payment.', 8)
    if stamp:
        c.saveState()
        c.translate(W - 170, 210)
        c.rotate(14)
        c.setStrokeColor(colors.HexColor('#c0392b'))
        c.setFillColor(colors.HexColor('#c0392b'))
        c.setLineWidth(2)
        c.roundRect(-10, -12, 150, 40, 6, stroke=1, fill=0)
        c.setFont('Sans-Bold', 15)
        c.drawCentredString(65, 8, stamp[0])
        c.setFont('Sans', 7.5)
        c.drawCentredString(65, -4, stamp[1])
        c.restoreState()
    d.footer('This is a computer-generated invoice. No signature is required.  ·  Sample document for demonstration.')
    d.save()


# ------------------------------------------------------------------ supplier invoices, layout B (Supplier MY (EDI))
def invoice_edi(path, number, date, po, lines, due, name=None):
    sup = dict(SUPPLIER_EDI, name=name or SUPPLIER_EDI['name'])
    d = Doc(path, '#3d3d3d', font='Serif')
    c = d.c
    d.text(M, H - 60, sup['name'], 16, True)
    y = H - 74
    for line in sup['lines']:
        d.text(M, y, line, 8)
        y -= 11
    d.text(M, y, sup['reg'] + '  |  ' + sup['sst'], 7.5, False, colors.HexColor('#555555'))
    d.text(W - M, H - 58, 'INVOICE', 24, True, colors.HexColor('#8a6d1d'), 'right')
    c.setStrokeColor(colors.HexColor('#8a6d1d'))
    c.setLineWidth(1.5)
    c.line(M, H - 140, W - M, H - 140)

    y = H - 162
    d.block(M, y, 'INVOICE TO', US, 8.5)
    boxes = [('Document no.', number), ('Date', date), ('Customer PO', po), ('Due', due)]
    bx = W - M - 220
    for i, (k, v) in enumerate(boxes):
        yy = y - i * 22
        c.setStrokeColor(colors.HexColor('#bbbbbb'))
        c.rect(bx, yy - 9, 220, 20, stroke=1, fill=0)
        d.text(bx + 6, yy - 2, k, 8, False, colors.HexColor('#555555'))
        d.text(bx + 214, yy - 2, v, 9, True, align='right')

    y -= 110
    rows = []
    net = 0
    for i, (code, desc, qty, uom, price) in enumerate(lines, 1):
        amt = qty * price
        net += amt
        rows.append([f'{i * 10}', desc + f'  [{code}]', f'{qty:g} {uom}', money(price), money(amt)])
    y = d.table(y, ['Item', 'Description', 'Quantity', 'Price (MYR)', 'Net (MYR)'], rows,
                [0.08, 0.5, 0.13, 0.14, 0.15], ['center', 'left', 'right', 'right', 'right'],
                head_fill=colors.HexColor('#5a5a5a'), grid=True)
    y -= 16
    y = d.totals(y, [('Net amount', money(net)), ('Tax (L0, 0%)', '0.00'), ('Invoice total MYR', money(net))], 210)
    y -= 16
    d.text(M, y, 'Remit to: ' + sup['bank'], 8.5)
    d.text(M, y - 12, 'Terms: payment within 30 days of invoice date. Interest may be charged on overdue amounts.', 8)
    d.footer(sup['name'] + '  ·  ' + sup['reg'] + '  ·  Sample document for demonstration.')
    d.save()


# ------------------------------------------------------------------ customer purchase order (Domestic MY Customer 1 -> us)
def purchase_order(path, number, date, delivery, lines):
    d = Doc(path, '#2e7d32')
    c = d.c
    d.text(M, H - 55, CUSTOMER_1['name'], 16, True, d.accent)
    y = H - 70
    for line in CUSTOMER_1['lines']:
        d.text(M, y, line, 8)
        y -= 11
    d.text(M, y, CUSTOMER_1['reg'], 7.5, False, colors.HexColor('#555555'))
    d.text(W - M, H - 55, 'PURCHASE ORDER', 19, True, align='right')
    meta = [('PO Number', number), ('PO Date', date), ('Delivery Date', delivery), ('Currency', 'MYR'), ('Payment Terms', '30 days')]
    yy = H - 78
    for k, v in meta:
        d.text(W - M - 160, yy, k, 8.5, False, colors.HexColor('#555555'))
        d.text(W - M, yy, v, 8.5, True, align='right')
        yy -= 13

    y = H - 175
    d.block(M, y, 'VENDOR', US)
    ship = {'name': CUSTOMER_1['name'] + ' - Warehouse', 'lines': ['Lot 5, Jalan Pelabur 23/1', 'Seksyen 23, 40300 Shah Alam', 'Selangor', 'Receiving: Mon-Fri 8am-4pm']}
    d.block(W / 2 + 10, y, 'SHIP TO', ship)

    y -= 95
    rows = []
    net = 0
    for i, (code, desc, qty, uom, price) in enumerate(lines, 1):
        amt = qty * price
        net += amt
        rows.append([str(i), code, desc, f'{qty:g}', uom, money(price), money(amt)])
    y = d.table(y, ['Line', 'Item Code', 'Description', 'Qty', 'UOM', 'Unit Price', 'Amount'], rows,
                [0.07, 0.12, 0.37, 0.08, 0.08, 0.13, 0.15], ['center', 'left', 'left', 'right', 'center', 'right', 'right'])
    y -= 14
    y = d.totals(y, [('Subtotal', money(net)), ('Total (MYR)', money(net))])
    y -= 18
    for s in ['1. Please quote our PO number on all delivery orders and invoices.',
              '2. Deliver to the ship-to address above. Partial deliveries only with prior approval.',
              '3. Prices as per your latest price list.']:
        d.text(M, y, s, 8)
        y -= 12
    y -= 30
    c.setStrokeColor(colors.black)
    c.line(M, y, M + 160, y)
    d.text(M, y - 12, 'Authorised by: Procurement Manager', 8)
    d.footer('Sample document for demonstration.')
    d.save()
    return net


# ------------------------------------------------------------------ customer payment advice (Domestic MY Customer 1 -> us)
def payment_advice(path, number, date, paid_on, items):
    d = Doc(path, '#6a1b9a')
    c = d.c
    c.setFillColor(d.accent)
    c.rect(M, H - 70, W - 2 * M, 34, stroke=0, fill=1)
    d.text(M + 10, H - 58, 'PAYMENT ADVICE / REMITTANCE', 14, True, colors.white)
    d.text(W - M - 10, H - 58, CUSTOMER_1['name'], 10, True, colors.white, 'right')

    y = H - 100
    d.block(M, y, 'FROM', CUSTOMER_1)
    d.block(W / 2 + 10, y, 'TO', US)
    y -= 90
    meta = [('Advice No.', number), ('Advice Date', date), ('Payment Date', paid_on), ('Payment Method', 'Bank transfer (IBG)'),
            ('Transaction Ref.', 'IBG' + number.replace('-', '')[-8:] + '77'), ('Currency', 'MYR')]
    for i, (k, v) in enumerate(meta):
        col = i % 2
        row = i // 2
        x = M + col * (W / 2 - M + 10)
        d.text(x, y - row * 14, k + ':', 8.5, False, colors.HexColor('#555555'))
        d.text(x + 95, y - row * 14, v, 8.5, True)
    y -= 60
    d.text(M, y, 'We have paid the following invoices:', 9)
    y -= 14
    rows = []
    total = 0
    for inv, inv_date, amount in items:
        total += amount
        rows.append([inv, inv_date, money(amount), '0.00', money(amount)])
    y = d.table(y, ['Invoice No.', 'Invoice Date', 'Invoice Amount', 'Discount', 'Amount Paid'], rows,
                [0.22, 0.18, 0.22, 0.16, 0.22], ['left', 'left', 'right', 'right', 'right'])
    y -= 14
    y = d.totals(y, [('Total paid (MYR)', money(total))], 220)
    y -= 20
    d.text(M, y, 'The amount was credited to your account ending 4410. Please contact accounts@customer-1.example for queries.', 8)
    d.footer('This advice is computer generated.  ·  Sample document for demonstration.')
    d.save()
    return total


ONES = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split()
TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split()


def words(n):
    def w(x):
        if x < 20:
            return ONES[x]
        if x < 100:
            return TENS[x // 10 - 2] + ('' if x % 10 == 0 else '-' + ONES[x % 10])
        if x < 1000:
            return ONES[x // 100] + ' hundred' + ('' if x % 100 == 0 else ' and ' + w(x % 100))
        return w(x // 1000) + ' thousand' + ('' if x % 1000 == 0 else ' ' + w(x % 1000))
    r = int(n)
    s = round((n - r) * 100)
    out = w(r).title()
    return out + (f' and cents {w(s).title()}' if s else '')


def scanned(src, dst, angle=1.1, seed=7):
    """Image-only copy that looks scanned: grey paper, slight tilt, noise, lower resolution."""
    from PIL import Image, ImageFilter
    import numpy as np
    base = dst[:-4]
    subprocess.run(['pdftoppm', '-r', '150', '-gray', '-png', '-singlefile', src, base], check=True)
    img = Image.open(base + '.png').convert('L')
    img = img.rotate(angle, resample=Image.BICUBIC, expand=False, fillcolor=255)
    rng = np.random.default_rng(seed)
    a = np.asarray(img).astype(np.float32)
    a = a * 0.93 + 8 + rng.normal(0, 7, a.shape)
    a = np.clip(a, 0, 255).astype(np.uint8)
    img = Image.fromarray(a).filter(ImageFilter.GaussianBlur(0.5))
    img.save(base + '.jpg', quality=72, dpi=(150, 150))
    subprocess.run(['img2pdf', base + '.jpg', '-o', dst, '--pagesize', 'A4'], check=True)
    os.remove(base + '.png')
    os.remove(base + '.jpg')


if __name__ == '__main__':
    p = lambda n: os.path.join(OUT, n)
    # 1. clean, one line: PO 4500000174 (54300001, TG0011 1 PC x 980.00)
    invoice_supplier1(p('01-invoice-DMS1-clean-PO4500000174.pdf'), 'DMS1-INV-26-1021', '21 Oct 2026', '4500000174', '20 Oct 2026',
                      [('TG0011', TG0011, 1, 'PC', 980.00)], '20 Nov 2026')
    # 2. two lines: PO 4500000175 items 10 (5 PC x 980.00) and 20 (4 PC x 120.00)
    invoice_supplier1(p('02-invoice-DMS1-two-lines-PO4500000175.pdf'), 'DMS1-INV-26-1022', '22 Oct 2026', '4500000175', '20 Oct 2026',
                      [('TG0011', TG0011, 5, 'PC', 980.00), ('TG0012', TG0012, 4, 'PC', 120.00)], '21 Nov 2026')
    # 2b. only item 20 of PO 4500000175, for when item 10 is already fully invoiced (invoice 5105600549)
    invoice_supplier1(p('02b-invoice-DMS1-item20-only-PO4500000175.pdf'), 'DMS1-INV-26-1023', '22 Oct 2026', '4500000175', '20 Oct 2026',
                      [('TG0012', TG0012, 4, 'PC', 120.00)], '21 Nov 2026')
    # 3. other supplier, other layout: PO 4500000171 (54100088, TG0011 1 PC x 100.00)
    invoice_edi(p('03-invoice-EDI-other-layout-PO4500000171.pdf'), 'SMY/2026/00871', '23 Oct 2026', '4500000171',
                [('TG0011', TG0011, 1, 'PC', 100.00)], '22 Nov 2026')
    # 4. same supplier, name printed differently (no exact SAP match): PO 4500000172
    invoice_edi(p('04-invoice-EDI-name-variant-PO4500000172.pdf'), 'SMY/2026/00872', '23 Oct 2026', '4500000172',
                [('TG0011', TG0011, 1, 'PC', 100.00)], '22 Nov 2026', name='Supplier Malaysia (EDI) Sdn. Bhd.')
    # 5. scanned copy: PO 4500000158 (54100088, TG0011 1 PC x 100.00)
    tmp = p('_05-source.pdf')
    invoice_edi(tmp, 'SMY/2026/00815', '16 Oct 2026', '4500000158', [('TG0011', TG0011, 1, 'PC', 100.00)], '15 Nov 2026')
    scanned(tmp, p('05-invoice-EDI-scanned-PO4500000158.pdf'))
    os.remove(tmp)
    # 6. the supplier sends invoice #1 again (new file, same invoice number): SAP already has it
    invoice_supplier1(p('06-invoice-DMS1-resent-duplicate-of-01.pdf'), 'DMS1-INV-26-1021', '21 Oct 2026', '4500000174', '20 Oct 2026',
                      [('TG0011', TG0011, 1, 'PC', 980.00)], '20 Nov 2026', stamp=('COPY', 'Re-sent 27 Oct 2026'))
    # 7. customer purchase order -> sales order: customer 54100001, materials with prices from earlier Grow sales orders
    purchase_order(p('07-purchase-order-Customer1-DMC1-PO-2610-018.pdf'), 'DMC1-PO-2610-018', '27 Oct 2026', '05 Nov 2026',
                   [('TG11', 'Trading Good 11', 10, 'PC', 78.98), ('TG12', 'Trading Good 12, Reorder Point', 5, 'PC', 78.98),
                    ('', 'Aluminium Sheet', 20, 'KG', 100.00)])
    # 8. customer payment advice: pays Grow billing documents 90000019, 90000022, 90000023 (customer 54100001)
    payment_advice(p('08-payment-advice-Customer1-RA-261027-01.pdf'), 'RA-261027-01', '27 Oct 2026', '27 Oct 2026',
                   [('90000019', '12 Jan 2026', 192.50), ('90000022', '06 Apr 2026', 12070.00), ('90000023', '06 Apr 2026', 6035.00)])
    print('\n'.join(sorted(os.listdir(OUT))))
