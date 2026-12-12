import os
import tempfile
from pathlib import Path

import pytest

_TMP = Path(tempfile.mkdtemp(prefix="documind-engine-tests-"))
os.environ["UPLOAD_DIR"] = str(_TMP)
os.environ.pop("DOCUMENT_ENGINE_TOKEN", None)

from app.config import settings  # noqa: E402

settings.cache_clear()


@pytest.fixture(scope="session")
def upload_dir() -> Path:
    return _TMP


@pytest.fixture(scope="session")
def client():
    from fastapi.testclient import TestClient

    from app.main import app

    return TestClient(app)
