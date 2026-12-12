"""XLSX / XLS / CSV parsing with header detection and cell-level source references."""
from __future__ import annotations

import csv
import io
from pathlib import Path
from typing import Any

import pandas as pd

from ..config import settings
from ..models import CellValue, ColumnInfo, SheetResult, SheetRow
from .normalize import normalize_cell


def column_letter(index: int) -> str:
    letters = ""
    index += 1
    while index:
        index, rem = divmod(index - 1, 26)
        letters = chr(65 + rem) + letters
    return letters


def read_workbook(path: Path, kind: str) -> list[tuple[str, pd.DataFrame]]:
    if kind == "csv":
        return [("CSV", _read_csv(path))]
    engine = "openpyxl" if kind == "xlsx" else "xlrd"
    frames = pd.read_excel(path, sheet_name=None, header=None, dtype=object, engine=engine)
    return list(frames.items())


def _read_csv(path: Path) -> pd.DataFrame:
    raw = path.read_bytes()
    for encoding in ("utf-8-sig", "cp1252", "latin-1"):
        try:
            text = raw.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    try:
        dialect = csv.Sniffer().sniff(text[:8192], delimiters=",;\t|")
        delimiter = dialect.delimiter
    except csv.Error:
        delimiter = ","
    return pd.read_csv(io.StringIO(text), sep=delimiter, header=None, dtype=str, keep_default_na=False, skip_blank_lines=False)


def _is_empty(value: Any) -> bool:
    return value is None or (isinstance(value, float) and pd.isna(value)) or (isinstance(value, str) and not value.strip())


def detect_header_row(df: pd.DataFrame, scan_rows: int = 20) -> int | None:
    """Return the 0-based index of the most plausible header row, or None."""
    best, best_score = None, 0.0
    width = df.shape[1]
    for idx in range(min(scan_rows, len(df))):
        values = [v for v in df.iloc[idx].tolist() if not _is_empty(v)]
        if len(values) < max(2, int(width * 0.5)):
            continue
        textual = [v for v in values if isinstance(v, str) and normalize_cell(v)[1] == "string"]
        unique = len({str(v).strip().lower() for v in values}) == len(values)
        score = len(textual) / len(values) + (0.2 if unique else 0) + len(values) / (width * 10)
        if score > best_score and len(textual) / len(values) >= 0.6:
            best, best_score = idx, score
    return best


def _unique_headers(values: list[Any]) -> list[str]:
    headers: list[str] = []
    seen: dict[str, int] = {}
    for i, value in enumerate(values):
        name = str(value).strip() if not _is_empty(value) else f"column_{column_letter(i)}"
        key = name.lower()
        if key in seen:
            seen[key] += 1
            name = f"{name}_{seen[key]}"
        else:
            seen[key] = 1
        headers.append(name)
    return headers


def parse_sheet(index: int, name: str, df: pd.DataFrame) -> SheetResult:
    limit = settings().max_sheet_rows
    df = df.dropna(axis=1, how="all") if not df.empty else df
    if df.empty:
        return SheetResult(sheet_index=index, sheet_name=str(name), header_row=None, columns=[], row_count=0, rows=[])
    original_cols = list(df.columns)
    header_idx = detect_header_row(df)
    headers = (
        _unique_headers(df.iloc[header_idx].tolist())
        if header_idx is not None
        else [f"column_{column_letter(int(c))}" for c in original_cols]
    )
    letters = [column_letter(int(c)) for c in original_cols]
    start = header_idx + 1 if header_idx is not None else 0

    rows: list[SheetRow] = []
    col_types: list[set[str]] = [set() for _ in headers]
    truncated = False
    for idx in range(start, len(df)):
        values = df.iloc[idx].tolist()
        if all(_is_empty(v) for v in values):
            continue  # skip empty rows but keep original row numbers for the rest
        if len(rows) >= limit:
            truncated = True
            break
        row_number = int(df.index[idx]) + 1
        cells: dict[str, CellValue] = {}
        for c, value in enumerate(values):
            raw, kind, normalized = normalize_cell(value)
            col_types[c].add(kind)
            cells[headers[c]] = CellValue(
                ref=f"{letters[c]}{row_number}", raw=raw if not hasattr(raw, "isoformat") else raw.isoformat(),
                normalized=normalized, type=kind,
            )
        rows.append(SheetRow(row_number=row_number, cells=cells))

    columns = []
    for c, header in enumerate(headers):
        kinds = col_types[c] - {"empty"}
        inferred = "empty" if not kinds else (next(iter(kinds)) if len(kinds) == 1 else "mixed")
        columns.append(ColumnInfo(index=c, letter=letters[c], header=header, inferred_type=inferred))
    return SheetResult(
        sheet_index=index,
        sheet_name=str(name),
        header_row=(int(df.index[header_idx]) + 1) if header_idx is not None else None,
        columns=columns,
        row_count=len(rows),
        rows=rows,
        truncated=truncated,
    )


def parse(path: Path, kind: str) -> list[SheetResult]:
    return [parse_sheet(i, name, df) for i, (name, df) in enumerate(read_workbook(path, kind))]


def sheet_names(path: Path, kind: str) -> list[str]:
    if kind == "csv":
        return ["CSV"]
    if kind == "xlsx":
        from openpyxl import load_workbook

        wb = load_workbook(path, read_only=True)
        try:
            return list(wb.sheetnames)
        finally:
            wb.close()
    import xlrd

    return xlrd.open_workbook(str(path), on_demand=True).sheet_names()
