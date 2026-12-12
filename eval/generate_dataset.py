"""Generate the labeled synthetic evaluation dataset for DocuMind AI.

Everything here is synthetic: suppliers, customers, numbers and amounts are invented.
Each document is written next to a ground-truth record (`ground_truth.json`) that states
what a correct system must extract — including fields that must be returned as null
because the document is ambiguous or does not state them — and which validation rules
must fire.

Usage (from the repo root, with the document-engine virtualenv):
    services/document-engine/.venv/bin/python eval/generate_dataset.py            # main dataset
    services/document-engine/.venv/bin/python eval/generate_dataset.py --large    # 1,000-page PDF
"""
from __future__ import annotations

import argparse
import datetime as dt
import io
import json
import random
import sys
from dataclasses import dataclass, field
from decimal import ROUND_HALF_UP, Decimal
from pathlib import Path

import fitz
import numpy as np
from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFilter, ImageFont

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT.parent / "services" / "document-engine"))
from app.processors.pdf import clean_text  # noqa: E402  (the engine's own text normalization)
SEED = 2026
TODAY = dt.date.today()
Q = Decimal("0.01")

SUPPLIERS = [
    "Northbridge Data Services Ltd", "Fabrikam Supplies GmbH", "Litware Consulting Inc", "Tailspin Logistics LLC",
    "Adatum Office Products", "Proseware Analytics Ltd", "Woodgrove Facilities Co", "Coho Print & Media",
    "Alpine Ski Rentals SA", "Lucerne Publishing AG", "Margie's Travel Ltd", "Wingtip Hardware Inc",
]
CUSTOMERS = ["Contoso Retail Group", "Relecloud Holdings", "VanArsdel Foods Ltd", "Trey Research Inc", "Humongous Insurance plc"]
ITEMS = [
    ("Consulting hours", 85, 160), ("Cloud hosting (monthly)", 120, 900), ("Data pipeline setup", 900, 3000),
    ("Office chairs", 90, 260), ("Laser printer toner", 35, 120), ("Courier delivery", 12, 60), ("Software licence", 150, 1200),
    ("Training workshop", 400, 2200), ("Network switch", 180, 650), ("Annual support plan", 300, 1800),
]
CURRENCY = {"USD": "$", "EUR": "€", "GBP": "£"}


def money(v: Decimal) -> str:
    return f"{v:,.2f}"


@dataclass
class Invoice:
    number: str | None
    date: dt.date | None
    date_text: str
    supplier: str
    customer: str | None
    items: list[tuple[str, int, Decimal]]
    tax_rate: Decimal
    currency: str | None            # ISO code a correct system must return (None => must be null)
    currency_style: str = "code"    # code | symbol | bare_dollar
    discount: Decimal | None = None
    shipping: Decimal | None = None
    printed_total: Decimal | None = None  # set to plant a TOTAL_MISMATCH
    layout: str = "A"
    expected_rules: list[str] = field(default_factory=list)

    @property
    def subtotal(self) -> Decimal:
        return sum((Decimal(q) * u).quantize(Q) for _, q, u in self.items)

    @property
    def tax(self) -> Decimal:
        return ((self.subtotal - (self.discount or 0)) * self.tax_rate / 100).quantize(Q, ROUND_HALF_UP)

    @property
    def computed_total(self) -> Decimal:
        return self.subtotal - (self.discount or 0) + (self.shipping or 0) + self.tax

    @property
    def total(self) -> Decimal:
        return self.printed_total if self.printed_total is not None else self.computed_total

    def amount(self, v: Decimal) -> str:
        if self.currency_style == "symbol":
            # "$" alone is ambiguous (USD/CAD/AUD...) and must yield a null currency; the
            # bare-dollar case is covered by its own labeled document, so USD uses "US$" here.
            return f"{'US$' if self.currency == 'USD' else CURRENCY[self.currency]}{money(v)}"
        if self.currency_style == "bare_dollar":
            return f"${money(v)}"
        return f"{self.currency} {money(v)}"

    def truth(self) -> dict:
        return {
            "invoice_number": self.number,
            "invoice_date": self.date.isoformat() if self.date else None,
            "supplier_name": self.supplier,
            "customer_name": self.customer,
            "subtotal": str(self.subtotal),
            "tax": str(self.tax),
            "discount": str(self.discount) if self.discount else None,
            "shipping": str(self.shipping) if self.shipping else None,
            "other_charges": None,
            "total": str(self.total),
            "currency": self.currency,
            "line_items": [{"description": d, "quantity": q, "unit_price": str(u), "amount": str((Decimal(q) * u).quantize(Q))} for d, q, u in self.items],
            "expected_rules": sorted(set(self.expected_rules)),
        }


# ---------------------------------------------------------------------------
# Layouts: each returns a list of pages, each page a list of text lines
# ---------------------------------------------------------------------------
def item_rows(inv: Invoice) -> list[str]:
    rows = [f"{'Description':<26}{'Qty':>5}{'Unit price':>13}{'Amount':>13}"]
    for d, q, u in inv.items:
        rows.append(f"{d:<26}{q:>5}{money(u):>13}{money((Decimal(q) * u).quantize(Q)):>13}")
    return rows


def totals_block(inv: Invoice) -> list[str]:
    if inv.layout == "A":
        out = [f"Subtotal: {money(inv.subtotal)}"]
        if inv.discount:
            out.append(f"Discount: -{money(inv.discount)}")
        if inv.shipping:
            out.append(f"Shipping: {money(inv.shipping)}")
        out += [f"Tax ({inv.tax_rate}%): {money(inv.tax)}", f"Total: {inv.amount(inv.total)}"]
    elif inv.layout == "B":
        out = [f"Net amount: {money(inv.subtotal)}"]
        if inv.discount:
            out.append(f"Less discount: {money(inv.discount)}")
        if inv.shipping:
            out.append(f"Delivery charge: {money(inv.shipping)}")
        out += [f"VAT {inv.tax_rate}%: {money(inv.tax)}", f"Amount due: {inv.amount(inv.total)}"]
    else:
        out = [f"Sub-total  {money(inv.subtotal)}"]
        if inv.discount:
            out.append(f"Less discount  ({money(inv.discount)})")
        if inv.shipping:
            out.append(f"Freight  {money(inv.shipping)}")
        out += [f"Sales tax  {money(inv.tax)}", f"TOTAL DUE  {inv.amount(inv.total)}"]
    return out


def header_block(inv: Invoice) -> list[str]:
    num = inv.number
    if inv.layout == "A":
        out = ["INVOICE"]
        if num:
            out.append(f"Invoice Number: {num}")
        out += [f"Invoice Date: {inv.date_text}", f"Supplier: {inv.supplier}"]
        if inv.customer:
            out.append(f"Bill To: {inv.customer}")
    elif inv.layout == "B":
        out = [inv.supplier.upper(), "TAX INVOICE"]
        out.append(f"Invoice # {num}    Dated {inv.date_text}" if num else f"Dated {inv.date_text}")
        if inv.customer:
            out.append(f"Customer: {inv.customer}")
    else:
        out = [inv.supplier, "Billing statement"]
        if num:
            out.append(f"Inv. No. {num}")
        out.append(f"Issued: {inv.date_text}")
        if inv.customer:
            out.append(f"Sold to: {inv.customer}")
    return out


def invoice_pages(inv: Invoice, pages: int = 1, filler: list[list[str]] | None = None) -> list[list[str]]:
    """One invoice over `pages` pages: header+items first, totals on the last page."""
    if pages == 1:
        return [header_block(inv) + [""] + item_rows(inv) + [""] + totals_block(inv)]
    first = header_block(inv) + [""] + item_rows(inv)
    out = [first]
    for k in range(2, pages):
        out.append([f"Invoice {inv.number} - continued (page {k} of {pages})", ""] + (filler[k - 2] if filler else []))
    out.append([f"Invoice {inv.number} - continued (page {pages} of {pages})", ""] + totals_block(inv) + ["", "Payment terms: 30 days net."])
    return out


# ---------------------------------------------------------------------------
# Rendering
# ---------------------------------------------------------------------------
# The PDF base-14 fonts cannot encode currency symbols such as the euro sign, so embed
# Unicode TrueType fonts when the machine has them (macOS does); verify_digital() fails the
# build if any labeled text is not in the resulting text layer.
FONT_DIR = Path("/System/Library/Fonts/Supplemental")
FONTS = [("arial", "Arial.ttf"), ("courier", "Courier New.ttf"), ("times", "Times New Roman.ttf")]


_FONT_CACHE: dict[str, fitz.Font] = {}


def insert_line(page: fitz.Page, pos: tuple[float, float], text: str, size: float, font: tuple[str, str]) -> None:
    # TextWriter embeds the font as a Unicode (CID) font. page.insert_text() re-uses the first
    # single-byte encoding registered under a font name, which silently turns a later "\u20ac" into "\u00b7".
    name, file = font
    path = FONT_DIR / file
    key = str(path) if path.exists() else "helv"
    if key not in _FONT_CACHE:
        _FONT_CACHE[key] = fitz.Font(fontfile=key) if path.exists() else fitz.Font("helv")
    tw = fitz.TextWriter(page.rect)
    tw.append(pos, text, font=_FONT_CACHE[key], fontsize=size)
    tw.write_text(page)


def write_digital_pdf(path: Path, pages: list[list[str]], font: tuple[str, str] = FONTS[0]) -> None:
    doc = fitz.open()
    for lines in pages:
        page = doc.new_page(width=595, height=842)
        y = 64
        for line in lines:
            insert_line(page, (50, y), line, 10, font)
            y += 17
    doc.save(path, garbage=3, deflate=True)
    doc.close()


def render_image(lines: list[str], skew: float, noise: float, blur: float, seed: int) -> Image.Image:
    font = ImageFont.load_default(size=26)
    img = Image.new("RGB", (1400, 90 + 44 * max(len(lines), 22)), "white")
    draw = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        draw.text((60, 45 + i * 44), line, fill="black", font=font)
    if skew:
        img = img.rotate(skew, expand=True, fillcolor="white", resample=Image.BICUBIC)
    if noise:
        arr = np.array(img).astype(np.int16)
        arr += np.random.default_rng(seed).normal(0, noise, arr.shape).astype(np.int16)
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8))
    if blur:
        img = img.filter(ImageFilter.GaussianBlur(blur))
    return img


def png_bytes(img: Image.Image) -> bytes:
    buf = io.BytesIO()
    img.convert("L").save(buf, format="PNG", optimize=True)
    return buf.getvalue()


def add_image_page(doc: fitz.Document, img: Image.Image) -> None:
    page = doc.new_page(width=img.width * 0.42, height=img.height * 0.42)
    page.insert_image(page.rect, stream=png_bytes(img))


def write_scanned_pdf(path: Path, pages: list[list[str]], skew: float, noise: float, blur: float, seed: int) -> None:
    doc = fitz.open()
    for i, lines in enumerate(pages):
        add_image_page(doc, render_image(lines, skew, noise, blur, seed + i))
    doc.save(path, garbage=3, deflate=True)
    doc.close()


def verify_digital(path: Path, pages: list[list[str]]) -> None:
    """Guard: the text layer must contain exactly what the ground truth says (e.g. currency symbols)."""
    with fitz.open(path) as doc:
        for i, lines in enumerate(pages):
            text = " ".join(clean_text(doc[i].get_text()).split())
            for line in lines:
                want = " ".join(line.split())
                if want and want not in text:
                    raise SystemExit(f"{path.name} page {i + 1}: text layer lost {want!r}")


# ---------------------------------------------------------------------------
# Dataset
# ---------------------------------------------------------------------------
class Gen:
    def __init__(self, seed: int, prefix: str):
        self.r = random.Random(seed)
        self.prefix = prefix
        self.n = 0

    def number(self) -> str:
        self.n += 1
        return f"{self.prefix}-{self.r.randint(10, 99)}{self.n:04d}"

    def date(self) -> tuple[dt.date, str]:
        d = dt.date(2026, self.r.randint(1, 11), self.r.randint(13, 28))  # day > 12: never ambiguous
        style = self.r.choice(["iso", "dmy_text", "mdy_text", "dotted"])
        text = {"iso": d.isoformat(), "dmy_text": d.strftime("%d %b %Y"), "mdy_text": d.strftime("%B %d, %Y").replace(" 0", " "),
                "dotted": d.strftime("%d.%m.%Y")}[style]
        return d, text

    def invoice(self, **over) -> Invoice:
        d, dtext = self.date()
        items = [(desc, self.r.randint(1, 12), Decimal(self.r.randint(lo * 100, hi * 100)) / 100)
                 for desc, lo, hi in self.r.sample(ITEMS, self.r.randint(1, 4))]
        currency = self.r.choice(["USD", "EUR", "GBP"])
        inv = Invoice(
            number=self.number(), date=d, date_text=dtext, supplier=self.r.choice(SUPPLIERS), customer=self.r.choice(CUSTOMERS),
            items=items, tax_rate=Decimal(self.r.choice(["5", "7.5", "10", "19", "20"])),
            currency=currency, currency_style=self.r.choice(["code", "symbol"]), layout=self.r.choice("ABC"),
            discount=(Decimal(self.r.randint(10, 80)) if self.r.random() < 0.2 else None),
            shipping=(Decimal(self.r.randint(5, 45)) if self.r.random() < 0.25 else None),
        )
        for k, v in over.items():
            setattr(inv, k, v)
        return inv


def main_dataset(out: Path, seed: int = SEED) -> dict:
    g = Gen(seed, "EV" if seed == SEED else f"EV{seed}")
    docs: list[dict] = []

    def add(file: str, kind: str, pages: list[list[str]], invoices: list[Invoice], ocr: bool, **render):
        path = out / file
        if kind == "digital" or kind == "multi_digital":
            font = render.get("font", FONTS[0])
            write_digital_pdf(path, pages, font)
            verify_digital(path, pages)
        elif kind in ("scanned", "multi_scanned"):
            write_scanned_pdf(path, pages, render["skew"], render["noise"], render["blur"], render["seed"])
        elif kind == "image":
            img = render_image(pages[0], render["skew"], render["noise"], render["blur"], render["seed"])
            if file.endswith(".jpg"):
                img.convert("L").save(path, format="JPEG", quality=render.get("quality", 80))
            else:
                img.convert("L").save(path, format="PNG")
        docs.append({"file": file, "kind": kind, "pages": len(pages), "ocr_text": pages if ocr else None,
                     "invoices": [i.truth() for i in invoices]})

    # 1) Clean digital PDFs, three layouts, varied fonts / date + currency formats
    clean = []
    for i in range(10):
        inv = g.invoice(discount=None, shipping=None) if i < 5 else g.invoice()  # 2-5 go into the ledger
        clean.append(inv)
        add(f"digital-{i + 1:02d}.pdf", "digital", invoice_pages(inv), [inv], False, font=FONTS[i % 3])

    # 2) Digital PDFs with planted problems
    bad_total = g.invoice(layout="A")
    bad_total.printed_total = bad_total.computed_total + Decimal("100.00")
    bad_total.expected_rules.append("TOTAL_MISMATCH")
    add("digital-planted-total-mismatch.pdf", "digital", invoice_pages(bad_total), [bad_total], False)

    no_number = g.invoice(layout="A", number=None, expected_rules=["MISSING_INVOICE_NUMBER"])
    add("digital-planted-missing-number.pdf", "digital", invoice_pages(no_number), [no_number], False)

    ambiguous_date = g.invoice(layout="A")
    ambiguous_date.date, ambiguous_date.date_text = None, "03/04/2026"  # 3 April or 4 March? Must not be guessed.
    ambiguous_date.expected_rules.append("MISSING_DATE")
    add("digital-planted-ambiguous-date.pdf", "digital", invoice_pages(ambiguous_date), [ambiguous_date], False)

    bare_dollar = g.invoice(layout="C", currency=None, currency_style="bare_dollar", expected_rules=["MISSING_CURRENCY"])
    add("digital-planted-bare-dollar.pdf", "digital", invoice_pages(bare_dollar), [bare_dollar], False)

    future = g.invoice(layout="B")
    future.date = TODAY + dt.timedelta(days=200)
    future.date_text = future.date.strftime("%d %B %Y")
    future.expected_rules.append("FUTURE_DATE")
    add("digital-planted-future-date.pdf", "digital", invoice_pages(future), [future], False)

    # 3) Scanned PDFs (rasterized; no text layer) with increasing degradation
    scans = []
    for i, (skew, noise, blur) in enumerate([(0.0, 0, 0), (0.8, 8, 0.3), (1.5, 14, 0.5), (-2.0, 18, 0.6), (2.5, 22, 0.8), (-1.0, 12, 0.4)]):
        inv = g.invoice(currency_style="code", **({"discount": None, "shipping": None} if i < 2 else {}))
        scans.append(inv)
        add(f"scanned-{i + 1:02d}.pdf", "scanned", invoice_pages(inv), [inv], True, skew=skew, noise=noise, blur=blur, seed=100 + i)

    # 4) Images (PNG / JPEG photo-like)
    for i, (fmt, skew, noise, blur) in enumerate([("png", 0.0, 0, 0), ("png", 1.2, 10, 0.4), ("jpg", -0.8, 8, 0.5), ("jpg", 1.8, 16, 0.7)]):
        inv = g.invoice(currency_style="code")
        add(f"image-{i + 1:02d}.{fmt}", "image", invoice_pages(inv), [inv], True, skew=skew, noise=noise, blur=blur, seed=200 + i)

    # 5) Multi-invoice PDFs: three invoices, the last spanning two pages
    for i in range(2):
        a, b, c = g.invoice(), g.invoice(), g.invoice()
        pages = invoice_pages(a) + invoice_pages(b) + invoice_pages(c, pages=2)
        if i == 0:
            add("multi-invoice-digital.pdf", "multi_digital", pages, [a, b, c], False)
        else:
            add("multi-invoice-scanned.pdf", "multi_scanned", pages, [a, b, c], True, skew=1.0, noise=10, blur=0.4, seed=300)

    # 6) Exact duplicate of a clean invoice, re-scanned (uploaded after the original)
    dup_src = clean[0]
    dup = Invoice(**{**dup_src.__dict__, "expected_rules": ["DUPLICATE_INVOICE"]})
    add("duplicate-of-digital-01.pdf", "scanned", invoice_pages(dup), [dup], True, skew=0.7, noise=6, blur=0.3, seed=400)

    # 7) Accounts-payable ledger (deterministic mapping) — one planted typo in the total
    ledger_invs = clean[1:5] + scans[:2]
    wb = Workbook()
    ws = wb.active
    ws.title = "AP Ledger"
    ws.append(["Accounts payable ledger (synthetic)"])
    ws.append([])
    ws.append(["Invoice No", "Vendor", "Invoice Date", "Net", "Tax", "Total", "Currency"])
    ledger_truth, comparisons = [], []
    for k, inv in enumerate(ledger_invs):
        typo = k == 2
        total = inv.total + Decimal("9.00") if typo else inv.total
        assert not inv.discount and not inv.shipping  # ledger net must equal the document subtotal
        net = inv.subtotal
        ws.append([inv.number, inv.supplier, inv.date, float(net), float(inv.tax), float(total), inv.currency])
        ledger_truth.append({"invoice_number": inv.number, "invoice_date": inv.date.isoformat(), "supplier_name": inv.supplier,
                             "customer_name": None, "subtotal": str(net), "tax": str(inv.tax), "discount": None, "shipping": None, "other_charges": None,
                             "total": str(total), "currency": inv.currency, "line_items": [],
                             "expected_rules": ["TOTAL_MISMATCH"] if typo else []})
        src = next(d["file"] for d in docs if any(t["invoice_number"] == inv.number for t in d["invoices"]))
        comparisons.append({"document": src, "ledger": "ap-ledger.xlsx", "expected_outcome": "mismatch" if typo else "match",
                            "expected_discrepant_fields": ["total"] if typo else []})
    wb.save(out / "ap-ledger.xlsx")
    docs.append({"file": "ap-ledger.xlsx", "kind": "ledger", "pages": 0, "ocr_text": None, "invoices": ledger_truth})

    return {"dataset": "main" if seed == SEED else f"holdout-{seed}", "seed": seed, "generated_on": TODAY.isoformat(), "documents": docs, "comparisons": comparisons}


def large_dataset(out: Path, invoices: int = 200, pages_per_invoice: int = 5, scanned_every: int = 20) -> dict:
    """A single 1,000-page PDF: 200 invoices x 5 pages; every 20th invoice is scanned (50 OCR pages)."""
    g = Gen(SEED + 1, "EVL")
    r = random.Random(SEED + 2)
    doc = fitz.open()
    truth, ocr_pages = [], {}
    for n in range(invoices):
        inv = g.invoice()
        filler = [[f"Usage record {r.randint(100000, 999999)}  {r.choice(['API calls', 'Storage GB', 'Support tickets'])}  {r.randint(1, 900)} units  included"
                   for _ in range(r.randint(14, 24))] for _ in range(pages_per_invoice - 2)]
        pages = invoice_pages(inv, pages=pages_per_invoice, filler=filler)
        scanned = n % scanned_every == 0
        for lines in pages:
            if scanned:
                add_image_page(doc, render_image(lines, skew=r.uniform(-1.5, 1.5), noise=10, blur=0.4, seed=n))
                ocr_pages[len(doc)] = lines
            else:
                page = doc.new_page(width=595, height=842)
                y = 64
                for line in lines:
                    insert_line(page, (50, y), line, 9, FONTS[0])
                    y += 15
        truth.append(inv.truth())
    name = f"large-{invoices * pages_per_invoice}-pages.pdf"
    doc.save(out / name, garbage=3, deflate=True)
    doc.close()
    return {"dataset": "large", "seed": SEED + 1, "generated_on": TODAY.isoformat(), "comparisons": [],
            "documents": [{"file": name, "kind": "large_mixed", "pages": invoices * pages_per_invoice, "invoices": truth,
                           "ocr_text": None, "ocr_pages": {str(k): v for k, v in ocr_pages.items()}}]}


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--large", action="store_true", help="generate the 1,000-page PDF instead of the main dataset")
    ap.add_argument("--seed", type=int, default=SEED, help="another seed gives a fresh held-out dataset (written to dataset-<seed>)")
    args = ap.parse_args()
    out = ROOT / ("dataset-large" if args.large else "dataset" if args.seed == SEED else f"dataset-{args.seed}")
    out.mkdir(parents=True, exist_ok=True)
    for f in out.iterdir():
        f.unlink()
    gt = large_dataset(out) if args.large else main_dataset(out, args.seed)
    (out / "ground_truth.json").write_text(json.dumps(gt, indent=2))
    n_inv = sum(len(d["invoices"]) for d in gt["documents"])
    n_pages = sum(d["pages"] for d in gt["documents"])
    print(f"{out}: {len(gt['documents'])} documents, {n_pages} pages, {n_inv} labeled invoices")
