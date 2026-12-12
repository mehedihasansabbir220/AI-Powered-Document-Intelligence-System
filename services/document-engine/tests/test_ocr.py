"""OCR tests run the real PaddleOCR model (downloaded on first use, then cached)."""
import pytest

from tests import fixtures

pytestmark = pytest.mark.ocr


def _compact(text: str) -> str:
    return text.replace(" ", "")


@pytest.mark.parametrize("name,fmt", [("ocr.png", "PNG"), ("ocr.jpg", "JPEG"), ("ocr.tiff", "TIFF")])
def test_image_ocr(client, upload_dir, name, fmt):
    fixtures.image_file(upload_dir / name, fmt)
    page = client.post("/ocr/pages", json={"path": name, "kind": "image", "pages": [1]}).json()["pages"][0]
    assert page["status"] == "ocr_completed" and page["method"] == "ocr"
    assert "INV-2026-0042" in _compact(page["text"])
    assert "Northwind" in page["text"]
    assert 0.8 < page["ocr_confidence"] <= 1
    assert page["blocks"] and len(page["blocks"][0]["bbox"]) == 4


def test_scanned_pdf_ocr_with_skew_and_noise(client, upload_dir):
    fixtures.scanned_pdf(upload_dir / "scan-ocr.pdf", skew=2.0)
    page = client.post("/ocr/pages", json={"path": "scan-ocr.pdf", "kind": "pdf", "pages": [1]}).json()["pages"][0]
    assert page["status"] == "ocr_completed"
    text = _compact(page["text"])
    assert "3,300.00" in text or "3300.00" in text
    assert "INV-2026-0042" in text


def test_multi_frame_tiff(client, upload_dir):
    fixtures.image_file(upload_dir / "frames.tiff", "TIFF", frames=2)
    res = client.post("/ocr/pages", json={"path": "frames.tiff", "kind": "image", "pages": [1, 2]}).json()
    assert [p["page_number"] for p in res["pages"]] == [1, 2]
    assert all(p["status"] == "ocr_completed" for p in res["pages"])
    assert client.post("/ocr/pages", json={"path": "frames.tiff", "kind": "image", "pages": [3]}).status_code == 400


def test_deskew_estimate():
    import numpy as np

    from app.processors.ocr import estimate_skew

    img = np.array(fixtures.render_text_image(fixtures.INVOICE_LINES, skew_degrees=4.0).convert("L"))
    assert abs(abs(estimate_skew(img)) - 4.0) < 1.5


def test_preprocessing_is_adaptive():
    import numpy as np

    from app.processors.ocr import preprocess

    _, clean_meta = preprocess(np.array(fixtures.render_text_image(fixtures.INVOICE_LINES)))
    _, noisy_meta = preprocess(np.array(fixtures.render_text_image(fixtures.INVOICE_LINES, noise=True)))
    assert clean_meta["denoised"] is False
    assert noisy_meta["denoised"] is True
    assert clean_meta["contrast_enhanced"] is False


def test_low_contrast_scan_gets_enhanced_and_read(client, upload_dir):
    import numpy as np
    from PIL import Image

    img = np.array(fixtures.render_text_image(fixtures.INVOICE_LINES)).astype(np.float32)
    faded = (150 + img * (80 / 255)).astype(np.uint8)  # grey ink on grey paper
    Image.fromarray(faded).save(upload_dir / "faded.png")
    page = client.post("/ocr/pages", json={"path": "faded.png", "kind": "image", "pages": [1]}).json()["pages"][0]
    assert "Northwind" in page["text"]
