"""PaddleOCR with image preprocessing (deskew, denoise, contrast)."""
from __future__ import annotations

import logging
import threading
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageSequence

from ..config import settings
from ..models import PageResult, TextBlock
from .pdf import render_page

log = logging.getLogger(__name__)

_engine = None
_engine_lock = threading.Lock()
_infer_lock = threading.Lock()  # PaddleOCR predictors are not thread-safe


def engine():
    global _engine
    if _engine is None:
        with _engine_lock:
            if _engine is None:
                from paddleocr import PaddleOCR

                _engine = PaddleOCR(use_angle_cls=True, lang=settings().ocr_lang, show_log=False)
    return _engine


def estimate_skew(gray: np.ndarray) -> float:
    """Estimate text skew angle in degrees from the dark-pixel distribution."""
    inverted = cv2.bitwise_not(gray)
    thresh = cv2.threshold(inverted, 0, 255, cv2.THRESH_BINARY | cv2.THRESH_OTSU)[1]
    coords = np.column_stack(np.where(thresh > 0))
    if len(coords) < 50:
        return 0.0
    angle = cv2.minAreaRect(coords[:, ::-1].astype(np.float32))[-1]
    if angle > 45:
        angle -= 90
    elif angle < -45:
        angle += 90
    return float(angle)


def preprocess(rgb: np.ndarray) -> tuple[np.ndarray, dict]:
    """Grayscale -> denoise -> contrast (CLAHE) -> deskew. Returns BGR image for PaddleOCR."""
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    gray = cv2.medianBlur(gray, 3)
    clahe = cv2.createCLAHE(clipLimit=2.0, tileGridSize=(8, 8))
    gray = clahe.apply(gray)
    angle = estimate_skew(gray)
    applied = 0.0
    if 0.3 <= abs(angle) <= 15:
        h, w = gray.shape
        matrix = cv2.getRotationMatrix2D((w / 2, h / 2), angle, 1.0)
        gray = cv2.warpAffine(gray, matrix, (w, h), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REPLICATE)
        applied = angle
    return cv2.cvtColor(gray, cv2.COLOR_GRAY2BGR), {"deskew_degrees": round(applied, 2)}


def assemble_text(lines: list[tuple[list[float], str, float]]) -> str:
    """Group OCR line boxes into visual rows (top-to-bottom, left-to-right)."""
    if not lines:
        return ""
    items = sorted(lines, key=lambda it: ((it[0][1] + it[0][3]) / 2, it[0][0]))
    rows: list[list[tuple[list[float], str, float]]] = []
    for item in items:
        cy = (item[0][1] + item[0][3]) / 2
        height = max(item[0][3] - item[0][1], 1)
        if rows:
            last = rows[-1]
            last_cy = sum((i[0][1] + i[0][3]) / 2 for i in last) / len(last)
            if abs(cy - last_cy) < height * 0.6:
                last.append(item)
                continue
        rows.append([item])
    return "\n".join("   ".join(i[1] for i in sorted(row, key=lambda i: i[0][0])) for row in rows)


def ocr_array(rgb: np.ndarray) -> tuple[str, float | None, list[TextBlock], dict]:
    image, meta = preprocess(rgb)
    with _infer_lock:
        result = engine().ocr(image, cls=True)
    lines: list[tuple[list[float], str, float]] = []
    for page in result or []:
        for box, (text, conf) in page or []:
            xs = [p[0] for p in box]
            ys = [p[1] for p in box]
            lines.append(([float(min(xs)), float(min(ys)), float(max(xs)), float(max(ys))], text, float(conf)))
    blocks = [TextBlock(text=t, bbox=[round(v, 1) for v in b], confidence=round(c, 4)) for b, t, c in lines]
    confidence = round(sum(c for _, _, c in lines) / len(lines), 4) if lines else None
    return assemble_text(lines), confidence, blocks, meta


def image_frame_count(path: Path) -> int:
    with Image.open(path) as img:
        return getattr(img, "n_frames", 1)


def load_image_frame(path: Path, page_number: int) -> np.ndarray:
    with Image.open(path) as img:
        for index, frame in enumerate(ImageSequence.Iterator(img), start=1):
            if index == page_number:
                return np.array(frame.convert("RGB"))
    raise ValueError(f"image has no frame {page_number}")


def ocr_pages(path: Path, kind: str, pages: list[int]) -> list[PageResult]:
    results: list[PageResult] = []
    dpi = settings().ocr_dpi
    for page_number in pages:
        try:
            rgb = render_page(path, page_number, dpi) if kind == "pdf" else load_image_frame(path, page_number)
            text, confidence, blocks, _meta = ocr_array(rgb)
            text = text.strip()
            results.append(
                PageResult(
                    page_number=page_number,
                    status="ocr_completed" if text else "empty",
                    method="ocr",
                    text=text,
                    char_count=len(text),
                    width=float(rgb.shape[1]),
                    height=float(rgb.shape[0]),
                    ocr_confidence=confidence,
                    blocks=blocks,
                )
            )
        except Exception as exc:
            log.warning("OCR failed for page %s: %s", page_number, exc)
            results.append(PageResult(page_number=page_number, status="failed", method="ocr", error=str(exc)[:500]))
    return results
