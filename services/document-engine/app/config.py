from __future__ import annotations

import os
from functools import lru_cache
from pathlib import Path


def _load_repo_env() -> None:
    """Load the repository-root .env without overriding real environment variables."""
    env_file = Path(__file__).resolve().parents[3] / ".env"
    if not env_file.exists():
        return
    for line in env_file.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip("'\""))


class Settings:
    def __init__(self) -> None:
        _load_repo_env()
        repo_root = Path(__file__).resolve().parents[3]
        upload_dir = os.environ.get("UPLOAD_DIR", "./uploads")
        path = Path(upload_dir)
        self.upload_dir: Path = (path if path.is_absolute() else repo_root / path).resolve()
        self.engine_token: str | None = os.environ.get("DOCUMENT_ENGINE_TOKEN") or None
        self.ocr_lang: str = os.environ.get("OCR_LANG", "en")
        self.ocr_det_model: str = os.environ.get("OCR_DET_MODEL", "PP-OCRv5_mobile_det")
        self.ocr_rec_model: str = os.environ.get("OCR_REC_MODEL", "en_PP-OCRv5_mobile_rec")
        self.ocr_dpi: int = int(os.environ.get("OCR_DPI", "200"))
        self.min_text_chars: int = int(os.environ.get("MIN_TEXT_LAYER_CHARS", "25"))
        self.max_sheet_rows: int = int(os.environ.get("MAX_SHEET_ROWS", "50000"))
        self.embedding_model: str = os.environ.get("EMBEDDING_MODEL", "BAAI/bge-small-en-v1.5")
        self.extra_allowed_roots: list[Path] = [
            Path(p).resolve() for p in os.environ.get("ENGINE_EXTRA_ALLOWED_ROOTS", "").split(os.pathsep) if p
        ]


@lru_cache(maxsize=1)
def settings() -> Settings:
    return Settings()
