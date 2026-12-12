from __future__ import annotations

import logging
import time

from fastapi import Depends, FastAPI, HTTPException
from fastapi.concurrency import run_in_threadpool

from . import embeddings
from .config import settings
from .models import (
    EmbedRequest, EmbedResponse, OcrRequest, PagesResponse, PathRequest, PdfPagesRequest,
    SpreadsheetResponse, ValidateResponse,
)
from .processors import ocr, pdf, signatures, spreadsheet
from .security import require_token, resolve_stored_path

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s %(message)s")

app = FastAPI(
    title="DocuMind Document Engine",
    version="1.0.0",
    description="Internal service: file validation, PDF text extraction, OCR, spreadsheet parsing, local embeddings.",
)
protected = [Depends(require_token)]


@app.get("/health")
def health():
    return {"status": "ok", "service": "document-engine", "upload_dir_exists": settings().upload_dir.exists()}


@app.post("/validate", response_model=ValidateResponse, dependencies=protected)
async def validate(req: PathRequest) -> ValidateResponse:
    path = resolve_stored_path(req.path)
    detected, kind, mime = signatures.detect(path)
    if not detected:
        return ValidateResponse(valid=False, detected_type=None, file_kind=None, mime_type=None,
                                reason="Unsupported or unrecognised file signature")
    try:
        if kind == "pdf":
            count, encrypted = await run_in_threadpool(pdf.page_count, path)
            if encrypted:
                return ValidateResponse(valid=False, detected_type=detected, file_kind=kind, mime_type=mime,
                                        encrypted=True, reason="Password-protected PDFs are not supported")
            return ValidateResponse(valid=count > 0, detected_type=detected, file_kind=kind, mime_type=mime,
                                    page_count=count, reason=None if count else "PDF has no pages")
        if kind == "image":
            count = await run_in_threadpool(ocr.image_frame_count, path)
            return ValidateResponse(valid=True, detected_type=detected, file_kind=kind, mime_type=mime, page_count=count)
        names = await run_in_threadpool(spreadsheet.sheet_names, path, detected)
        return ValidateResponse(valid=True, detected_type=detected, file_kind=kind, mime_type=mime, sheet_names=names)
    except Exception as exc:  # corrupt files
        return ValidateResponse(valid=False, detected_type=detected, file_kind=kind, mime_type=mime,
                                reason=f"File could not be opened: {str(exc)[:200]}")


@app.post("/pdf/pages", response_model=PagesResponse, dependencies=protected)
async def pdf_pages(req: PdfPagesRequest) -> PagesResponse:
    if req.end_page < req.start_page or req.end_page - req.start_page >= 200:
        raise HTTPException(status_code=400, detail="Page range must be ascending and at most 200 pages")
    path = resolve_stored_path(req.path)
    started = time.perf_counter()
    total, pages = await run_in_threadpool(pdf.extract_pages, path, req.start_page, req.end_page, req.extract_tables)
    return PagesResponse(page_count=total, pages=pages, elapsed_ms=int((time.perf_counter() - started) * 1000))


@app.post("/ocr/pages", response_model=PagesResponse, dependencies=protected)
async def ocr_pages(req: OcrRequest) -> PagesResponse:
    path = resolve_stored_path(req.path)
    started = time.perf_counter()
    total = (await run_in_threadpool(pdf.page_count, path))[0] if req.kind == "pdf" else ocr.image_frame_count(path)
    invalid = [p for p in req.pages if p < 1 or p > total]
    if invalid:
        raise HTTPException(status_code=400, detail=f"Pages out of range: {invalid}")
    pages = await run_in_threadpool(ocr.ocr_pages, path, req.kind, req.pages)
    return PagesResponse(page_count=total, pages=pages, elapsed_ms=int((time.perf_counter() - started) * 1000))


@app.post("/spreadsheet/parse", response_model=SpreadsheetResponse, dependencies=protected)
async def spreadsheet_parse(req: PathRequest) -> SpreadsheetResponse:
    path = resolve_stored_path(req.path)
    detected, kind, _ = signatures.detect(path)
    if kind not in ("spreadsheet", "csv"):
        raise HTTPException(status_code=415, detail="File is not a spreadsheet or CSV")
    started = time.perf_counter()
    sheets = await run_in_threadpool(spreadsheet.parse, path, detected)
    return SpreadsheetResponse(sheets=sheets, elapsed_ms=int((time.perf_counter() - started) * 1000))


@app.post("/embed", response_model=EmbedResponse, dependencies=protected)
async def embed(req: EmbedRequest) -> EmbedResponse:
    vectors = await run_in_threadpool(embeddings.embed, req.texts)
    return EmbedResponse(model=settings().embedding_model, dimensions=embeddings.DIMENSIONS, vectors=vectors)
