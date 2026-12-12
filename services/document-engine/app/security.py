from __future__ import annotations

from pathlib import Path

from fastapi import Header, HTTPException

from .config import settings


def resolve_stored_path(raw: str) -> Path:
    """Resolve a storage path and refuse anything outside the private upload directory."""
    s = settings()
    candidate = Path(raw)
    resolved = (candidate if candidate.is_absolute() else s.upload_dir / candidate).resolve()
    allowed = [s.upload_dir, *s.extra_allowed_roots]
    if not any(resolved == root or root in resolved.parents for root in allowed):
        raise HTTPException(status_code=400, detail="Path is outside the allowed storage directory")
    if not resolved.is_file():
        raise HTTPException(status_code=404, detail="File not found")
    return resolved


def require_token(x_engine_token: str | None = Header(default=None)) -> None:
    expected = settings().engine_token
    if expected and x_engine_token != expected:
        raise HTTPException(status_code=401, detail="Invalid engine token")
