"""OCR tests run the real PaddleOCR model (downloaded on first use)."""
import pytest

from tests import fixtures

pytestmark = pytest.mark.ocr


@pytest.mark.parametrize("name,fmt", [("ocr.png", "PNG"), ("ocr.jpg", "JPEG"), ("ocr.tiff", "TIFF")])
def test_image_ocr(client, upload_dir, name, fmt):
    fixtures.image_file(upload_dir / name, fmt)
    res = client.post("/ocr/pages", json={"path": name, "kind": "image", "pages": [1]}).json()
    page = res["pages"][0]
    assert page["status"] == "ocr_completed" and page["method"] == "ocr"
    assert "INV-2026-0042" in page["text"].replace(" ", "")
    assert 0 < page["ocr_confidence"] <= 1


def test_scanned_pdf_ocr_with_skew_and_noise(client, upload_dir):
    fixtures.scanned_pdf(upload_dir / "scan-ocr.pdf", skew=2.0)
    page = client.post("/ocr/pages", json={"path": "scan-ocr.pdf", "kind": "pdf", "pages": [1]}).json()["pages"][0]
    assert page["status"] == "ocr_completed"
    text = page["text"].replace(" ", "")
    assert "3,300.00" in text or "3300.00" in text
    assert "Northwind" in page["text"]


def test_multi_frame_tiff(client, upload_dir):
    fixtures.image_file(upload_dir / "frames.tiff", "TIFF", frames=2)
    res = client.post("/ocr/pages", json={"path": "frames.tiff", "kind": "image", "pages": [1, 2]}).json()
    assert [p["page_number"] for p in res["pages"]] == [1, 2]
    assert client.post("/ocr/pages", json={"path": "frames.tiff", "kind": "image", "pages": [3]}).status_code == 400


def test_deskew_estimate():
    import numpy as np
    import cv2
    from app.processors.ocr import estimate_skew

    img = np.array(fixtures.render_text_image(fixtures.INVOICE_LINES, skew_degrees=4.0).convert("L"))
    assert abs(abs(estimate_skew(img)) - 4.0) < 1.5
