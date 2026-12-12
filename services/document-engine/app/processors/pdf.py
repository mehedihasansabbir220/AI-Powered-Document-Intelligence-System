"""Digital PDF extraction with PyMuPDF (text + blocks) and pdfplumber (tables).

Pages are processed per requested range so a 1,000-page PDF is never loaded into
memory as a whole: PyMuPDF loads page objects lazily and pdfplumber is opened with
an explicit page subset.
"""
from __future__ import annotations

import logging
from pathlib import Path

import fitz  # PyMuPDF
import pdfplumber

from ..config import settings
from ..models import PageResult, TextBlock

log = logging.getLogger(__name__)

# Text layers of real PDFs often map glyphs to look-alike code points: embedded TrueType fonts
# frequently map the hyphen glyph to U+00AD (soft hyphen, invisible when re-rendered) and the
# space glyph to U+00A0. Left as is, "INV-0042" becomes "INV\u00ad0042", which breaks invoice
# numbers, amounts and search. Only these look-alikes are mapped; content is otherwise untouched.
_LOOKALIKES = str.maketrans({
    "\u00a0": " ", "\u2007": " ", "\u202f": " ", "\u2009": " ", "\u2002": " ", "\u2003": " ",
    "\u00ad": "-", "\u2010": "-", "\u2011": "-", "\u2212": "-",
    "\ufb00": "ff", "\ufb01": "fi", "\ufb02": "fl", "\ufb03": "ffi", "\ufb04": "ffl",
    "\u200b": None, "\u200c": None, "\u200d": None, "\ufeff": None,
})


def clean_text(text: str) -> str:
    return text.translate(_LOOKALIKES)


def page_count(path: Path) -> tuple[int, bool]:
    with fitz.open(path) as doc:
        return doc.page_count, bool(doc.needs_pass)


def extract_pages(path: Path, start: int, end: int, extract_tables: bool = True) -> tuple[int, list[PageResult]]:
    min_chars = settings().min_text_chars
    results: list[PageResult] = []
    with fitz.open(path) as doc:
        total = doc.page_count
        end = min(end, total)
        for page_number in range(start, end + 1):
            try:
                page = doc.load_page(page_number - 1)
                text = clean_text(page.get_text("text", sort=True) or "")
                blocks = [
                    TextBlock(text=clean_text(b[4]).strip(), bbox=[round(b[0], 2), round(b[1], 2), round(b[2], 2), round(b[3], 2)])
                    for b in page.get_text("blocks", sort=True)
                    if b[6] == 0 and b[4].strip()
                ]
                image_count = len(page.get_images(full=False))
                stripped = text.strip()
                if len(stripped) >= min_chars:
                    status, method = "text_extracted", "text_layer"
                elif image_count > 0 or page.get_drawings():
                    status, method = "needs_ocr", None
                else:
                    status, method = ("text_extracted", "text_layer") if stripped else ("empty", None)
                results.append(
                    PageResult(
                        page_number=page_number,
                        status=status,
                        method=method,
                        text=stripped if status == "text_extracted" else "",
                        char_count=len(stripped) if status == "text_extracted" else 0,
                        width=round(page.rect.width, 2),
                        height=round(page.rect.height, 2),
                        image_count=image_count,
                        blocks=blocks if status == "text_extracted" else [],
                    )
                )
            except Exception as exc:  # isolate page failures
                log.warning("page %s failed: %s", page_number, exc)
                results.append(PageResult(page_number=page_number, status="failed", error=str(exc)[:500]))

    if extract_tables:
        _attach_tables(path, results)
    return total, results


def _attach_tables(path: Path, results: list[PageResult]) -> None:
    wanted = [r.page_number for r in results if r.status == "text_extracted"]
    if not wanted:
        return
    by_number = {r.page_number: r for r in results}
    try:
        with pdfplumber.open(path, pages=wanted) as pdf:
            for page in pdf.pages:
                try:
                    tables = page.extract_tables() or []
                    by_number[page.page_number].tables = [
                        [[(clean_text(cell).strip() if isinstance(cell, str) else cell) for cell in row] for row in table]
                        for table in tables
                        if table and len(table) > 1
                    ][:10]
                except Exception as exc:  # tables are best-effort context
                    log.info("table extraction failed on page %s: %s", page.page_number, exc)
                finally:
                    page.close()
    except Exception as exc:
        log.info("pdfplumber failed: %s", exc)


def render_page(path: Path, page_number: int, dpi: int):
    """Render one PDF page to an RGB numpy array."""
    import numpy as np

    with fitz.open(path) as doc:
        page = doc.load_page(page_number - 1)
        pix = page.get_pixmap(dpi=dpi, colorspace=fitz.csRGB, alpha=False)
        return np.frombuffer(pix.samples, dtype=np.uint8).reshape(pix.height, pix.width, 3).copy()
