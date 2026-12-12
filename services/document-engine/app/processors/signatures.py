"""File-type detection from magic bytes (never trust the extension or client MIME type)."""
from __future__ import annotations

import zipfile
from pathlib import Path

OLE_MAGIC = bytes.fromhex("D0CF11E0A1B11AE1")


def detect(path: Path) -> tuple[str | None, str | None, str | None]:
    """Return (detected_type, file_kind, mime_type) or (None, None, None)."""
    with path.open("rb") as fh:
        head = fh.read(8192)

    if head.startswith(b"%PDF-"):
        return "pdf", "pdf", "application/pdf"
    if head.startswith(b"\xff\xd8\xff"):
        return "jpeg", "image", "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png", "image", "image/png"
    if head.startswith(b"II*\x00") or head.startswith(b"MM\x00*"):
        return "tiff", "image", "image/tiff"
    if head.startswith(b"PK\x03\x04"):
        try:
            with zipfile.ZipFile(path) as zf:
                names = set(zf.namelist())
            if "[Content_Types].xml" in names and any(n.startswith("xl/") for n in names):
                return "xlsx", "spreadsheet", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        except zipfile.BadZipFile:
            return None, None, None
        return None, None, None
    if head.startswith(OLE_MAGIC):
        # OLE2 compound file; legacy .xls workbooks contain a "Workbook" or "Book" stream.
        if b"W\x00o\x00r\x00k\x00b\x00o\x00o\x00k" in _read_all(path, 1 << 20) or b"B\x00o\x00o\x00k" in head:
            return "xls", "spreadsheet", "application/vnd.ms-excel"
        return None, None, None
    if _looks_like_csv(head):
        return "csv", "csv", "text/csv"
    return None, None, None


def _read_all(path: Path, limit: int) -> bytes:
    with path.open("rb") as fh:
        return fh.read(limit)


def _looks_like_csv(head: bytes) -> bool:
    if not head or b"\x00" in head:
        return False
    try:
        text = head.decode("utf-8-sig")
    except UnicodeDecodeError:
        try:
            text = head.decode("latin-1")
        except UnicodeDecodeError:
            return False
    lines = [line for line in text.splitlines() if line.strip()][:5]
    if not lines:
        return False
    for delim in (",", ";", "\t", "|"):
        counts = [line.count(delim) for line in lines]
        if counts[0] >= 1 and all(c >= 1 for c in counts):
            return True
    return False
