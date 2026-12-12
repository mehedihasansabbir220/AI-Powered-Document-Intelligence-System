"""Synthetic test-document generators (no real financial data)."""
from __future__ import annotations

import datetime as dt
import io
import random
from pathlib import Path

import fitz
import numpy as np
from openpyxl import Workbook
from PIL import Image, ImageDraw, ImageFilter, ImageFont

INVOICE_LINES = [
    "INVOICE",
    "Invoice Number: INV-2026-0042",
    "Invoice Date: 2026-11-15",
    "Supplier: Northwind Analytics Ltd",
    "Bill To: Contoso Retail Group",
    "Description            Qty   Unit Price   Amount",
    "Data Pipeline Setup      2      1,250.00   2,500.00",
    "Monthly Support          1        500.00     500.00",
    "Subtotal: 3,000.00",
    "Tax (10%): 300.00",
    "Total: USD 3,300.00",
]


def digital_pdf(path: Path, pages: int = 1, lines: list[str] | None = None) -> Path:
    doc = fitz.open()
    for p in range(pages):
        page = doc.new_page(width=595, height=842)
        y = 72
        for line in (lines or INVOICE_LINES):
            page.insert_text((60, y), line if p == 0 else f"{line} (page {p + 1})", fontsize=11, fontname="cour")
            y += 20
        # a ruled table so pdfplumber can detect it
        top = y + 20
        for r in range(4):
            page.draw_line((60, top + r * 20), (460, top + r * 20))
        for x in (60, 260, 360, 460):
            page.draw_line((x, top), (x, top + 60))
        for r, row in enumerate([("Item", "Qty", "Amount"), ("Widget", "2", "40.00"), ("Gadget", "1", "60.00")]):
            for c, (x, cell) in enumerate(zip((65, 265, 365), row)):
                page.insert_text((x, top + r * 20 + 14), cell, fontsize=10)
    doc.save(path)
    doc.close()
    return path


def render_text_image(lines: list[str], skew_degrees: float = 0.0, noise: bool = False, scale: int = 1) -> Image.Image:
    font = ImageFont.load_default(size=26 * scale)
    width, height = 1400 * scale, (80 + 46 * len(lines)) * scale
    img = Image.new("RGB", (width, height), "white")
    draw = ImageDraw.Draw(img)
    for i, line in enumerate(lines):
        draw.text((60 * scale, (40 + i * 46) * scale), line, fill="black", font=font)
    if skew_degrees:
        img = img.rotate(skew_degrees, expand=True, fillcolor="white", resample=Image.BICUBIC)
    if noise:
        rng = np.random.default_rng(7)
        arr = np.array(img).astype(np.int16)
        arr += rng.normal(0, 18, arr.shape).astype(np.int16)
        img = Image.fromarray(np.clip(arr, 0, 255).astype(np.uint8)).filter(ImageFilter.GaussianBlur(0.6))
    return img


def scanned_pdf(path: Path, lines: list[str] | None = None, skew: float = 1.5) -> Path:
    img = render_text_image(lines or INVOICE_LINES, skew_degrees=skew, noise=True)
    buf = io.BytesIO()
    img.save(buf, format="PNG")
    doc = fitz.open()
    page = doc.new_page(width=img.width * 0.5, height=img.height * 0.5)
    page.insert_image(page.rect, stream=buf.getvalue())
    doc.save(path)
    doc.close()
    return path


def image_file(path: Path, fmt: str, lines: list[str] | None = None, frames: int = 1) -> Path:
    imgs = [render_text_image(lines or INVOICE_LINES) for _ in range(frames)]
    if fmt == "TIFF" and frames > 1:
        imgs[0].save(path, format="TIFF", save_all=True, append_images=imgs[1:])
    else:
        imgs[0].save(path, format=fmt)
    return path


def xlsx_workbook(path: Path) -> Path:
    wb = Workbook()
    ws = wb.active
    ws.title = "Ledger"
    ws.append(["Accounts Payable Ledger - synthetic"])
    ws.append([])
    ws.append(["Invoice No", "Vendor", "Invoice Date", "Net", "VAT", "Total", "Currency"])
    ws.append(["INV-2026-0042", "Northwind Analytics Ltd", dt.date(2026, 11, 15), 3000, 300, 3300, "USD"])
    ws.append([])
    ws.append(["INV-2026-0043", "Fabrikam Supplies", "2026-11-20", "1,200.50", "120.05", "1,320.55", "EUR"])
    ws.append(["INV-2026-0044", "Litware Inc", "03/04/2026", None, None, "(50.00)", "USD"])
    second = wb.create_sheet("Summary")
    second.append(["Month", "Count"])
    second.append(["2026-11", 3])
    wb.save(path)
    return path


def xls_workbook(path: Path) -> Path:
    """Legacy Excel 97-2003 (.xls, BIFF8) ledger, written with xlwt (test-only dependency)."""
    import xlwt

    wb = xlwt.Workbook()
    ws = wb.add_sheet("Ledger")
    date_style = xlwt.easyxf(num_format_str="YYYY-MM-DD")
    ws.write(0, 0, "Legacy AP ledger - synthetic")
    for c, h in enumerate(["Invoice No", "Vendor", "Invoice Date", "Net", "VAT", "Total", "Currency"]):
        ws.write(2, c, h)
    rows = [("INV-2026-0042", "Northwind Analytics Ltd", dt.date(2026, 11, 15), 3000, 300, 3300, "USD"),
            ("INV-2026-0043", "Fabrikam Supplies", dt.date(2026, 11, 20), 1200.5, 120.05, 1320.55, "EUR")]
    for r, row in enumerate(rows, start=3):
        for c, v in enumerate(row):
            ws.write(r, c, v, date_style) if isinstance(v, dt.date) else ws.write(r, c, v)
    wb.add_sheet("Notes").write(0, 0, "no invoice columns here")
    wb.save(str(path))
    return path


def csv_file(path: Path) -> Path:
    path.write_text(
        "Invoice Number;Supplier;Date;Amount;Currency\n"
        "INV-1;Acme Corp;15/11/2026;1.234,56;EUR\n"
        ";;;;\n"
        "INV-2;Globex;2026-11-02;99.10;USD\n",
        encoding="utf-8",
    )
    return path


def random_bytes(path: Path) -> Path:
    path.write_bytes(bytes(random.Random(1).randrange(256) for _ in range(2048)))
    return path
