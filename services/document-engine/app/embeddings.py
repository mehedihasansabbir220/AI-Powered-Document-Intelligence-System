"""Local open-source embeddings via fastembed (ONNX Runtime, CPU). No external API."""
from __future__ import annotations

import threading

from .config import settings

_model = None
_lock = threading.Lock()
DIMENSIONS = 384


def model():
    global _model
    if _model is None:
        with _lock:
            if _model is None:
                from fastembed import TextEmbedding

                _model = TextEmbedding(model_name=settings().embedding_model)
    return _model


def embed(texts: list[str]) -> list[list[float]]:
    vectors = [v.tolist() for v in model().embed([t[:8000] for t in texts])]
    for v in vectors:
        if len(v) != DIMENSIONS:
            raise ValueError(f"embedding model returned {len(v)} dims, expected {DIMENSIONS}")
    return vectors
