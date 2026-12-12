from __future__ import annotations

from typing import Any, Literal

from pydantic import BaseModel, Field


class PathRequest(BaseModel):
    path: str = Field(min_length=1, description="Path of the stored file, relative to UPLOAD_DIR or absolute inside it")


class PdfPagesRequest(PathRequest):
    start_page: int = Field(ge=1)
    end_page: int = Field(ge=1)
    extract_tables: bool = True


class OcrRequest(PathRequest):
    kind: Literal["pdf", "image"]
    pages: list[int] = Field(min_length=1, max_length=50)


class EmbedRequest(BaseModel):
    texts: list[str] = Field(min_length=1, max_length=256)


class TextBlock(BaseModel):
    text: str
    bbox: list[float]  # x0, y0, x1, y1 in page points (PDF) or pixels (OCR)
    confidence: float | None = None


class PageResult(BaseModel):
    page_number: int
    status: Literal["text_extracted", "needs_ocr", "ocr_completed", "empty", "failed"]
    method: Literal["text_layer", "ocr"] | None = None
    text: str = ""
    char_count: int = 0
    width: float | None = None
    height: float | None = None
    image_count: int = 0
    ocr_confidence: float | None = None
    blocks: list[TextBlock] = []
    tables: list[list[list[str | None]]] = []
    error: str | None = None


class PagesResponse(BaseModel):
    page_count: int
    pages: list[PageResult]
    elapsed_ms: int


class ValidateResponse(BaseModel):
    valid: bool
    detected_type: str | None
    file_kind: Literal["pdf", "image", "spreadsheet", "csv"] | None
    mime_type: str | None
    page_count: int | None = None
    sheet_names: list[str] | None = None
    encrypted: bool = False
    reason: str | None = None


class CellValue(BaseModel):
    ref: str            # e.g. "C7"
    raw: Any            # original value as read
    normalized: Any     # number / ISO date / trimmed string / None
    type: Literal["number", "date", "string", "empty"]


class SheetRow(BaseModel):
    row_number: int     # 1-based spreadsheet row number
    cells: dict[str, CellValue]  # keyed by column header


class ColumnInfo(BaseModel):
    index: int
    letter: str
    header: str
    inferred_type: Literal["number", "date", "string", "empty", "mixed"]


class SheetResult(BaseModel):
    sheet_index: int
    sheet_name: str
    header_row: int | None
    columns: list[ColumnInfo]
    row_count: int
    rows: list[SheetRow]
    truncated: bool = False


class SpreadsheetResponse(BaseModel):
    sheets: list[SheetResult]
    elapsed_ms: int


class EmbedResponse(BaseModel):
    model: str
    dimensions: int
    vectors: list[list[float]]
