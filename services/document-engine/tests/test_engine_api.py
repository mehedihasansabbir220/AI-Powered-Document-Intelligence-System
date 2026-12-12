from decimal import Decimal
from tests import fixtures


def test_health(client):
    assert client.get("/health").json()["status"] == "ok"


def test_validate_detects_signatures(client, upload_dir):
    fixtures.digital_pdf(upload_dir / "a.pdf", pages=3)
    fixtures.image_file(upload_dir / "a.png", "PNG")
    fixtures.image_file(upload_dir / "a.jpg", "JPEG")
    fixtures.image_file(upload_dir / "multi.tiff", "TIFF", frames=2)
    fixtures.xlsx_workbook(upload_dir / "a.xlsx")
    fixtures.csv_file(upload_dir / "a.csv")
    fixtures.random_bytes(upload_dir / "fake.pdf")

    pdf = client.post("/validate", json={"path": "a.pdf"}).json()
    assert pdf["valid"] and pdf["file_kind"] == "pdf" and pdf["page_count"] == 3
    assert client.post("/validate", json={"path": "a.png"}).json()["detected_type"] == "png"
    assert client.post("/validate", json={"path": "a.jpg"}).json()["detected_type"] == "jpeg"
    tiff = client.post("/validate", json={"path": "multi.tiff"}).json()
    assert tiff["detected_type"] == "tiff" and tiff["page_count"] == 2
    xlsx = client.post("/validate", json={"path": "a.xlsx"}).json()
    assert xlsx["file_kind"] == "spreadsheet" and xlsx["sheet_names"] == ["Ledger", "Summary"]
    assert client.post("/validate", json={"path": "a.csv"}).json()["file_kind"] == "csv"
    fake = client.post("/validate", json={"path": "fake.pdf"}).json()
    assert fake["valid"] is False


def test_path_traversal_rejected(client):
    assert client.post("/validate", json={"path": "../../etc/passwd"}).status_code == 400
    assert client.post("/validate", json={"path": "/etc/passwd"}).status_code == 400


def test_digital_pdf_page_level_extraction(client, upload_dir):
    fixtures.digital_pdf(upload_dir / "multi.pdf", pages=5)
    res = client.post("/pdf/pages", json={"path": "multi.pdf", "start_page": 2, "end_page": 4}).json()
    assert res["page_count"] == 5
    assert [p["page_number"] for p in res["pages"]] == [2, 3, 4]
    page = res["pages"][0]
    assert page["status"] == "text_extracted" and page["method"] == "text_layer"
    assert "INV-2026-0042" in page["text"] and "(page 2)" in page["text"]
    assert page["blocks"] and len(page["blocks"][0]["bbox"]) == 4
    assert page["tables"], "ruled table should be detected by pdfplumber"


def test_scanned_pdf_flagged_for_ocr(client, upload_dir):
    fixtures.scanned_pdf(upload_dir / "scan.pdf")
    res = client.post("/pdf/pages", json={"path": "scan.pdf", "start_page": 1, "end_page": 1}).json()
    assert res["pages"][0]["status"] == "needs_ocr"


def test_page_range_capped(client, upload_dir):
    fixtures.digital_pdf(upload_dir / "cap.pdf", pages=1)
    assert client.post("/pdf/pages", json={"path": "cap.pdf", "start_page": 1, "end_page": 500}).status_code == 400


def test_xlsx_multi_sheet_parsing(client, upload_dir):
    fixtures.xlsx_workbook(upload_dir / "ledger.xlsx")
    sheets = client.post("/spreadsheet/parse", json={"path": "ledger.xlsx"}).json()["sheets"]
    assert [s["sheet_name"] for s in sheets] == ["Ledger", "Summary"]
    ledger = sheets[0]
    assert ledger["header_row"] == 3
    assert [c["header"] for c in ledger["columns"]][:3] == ["Invoice No", "Vendor", "Invoice Date"]
    assert ledger["row_count"] == 3  # empty row skipped
    first, second, third = ledger["rows"]
    assert first["row_number"] == 4 and first["cells"]["Invoice Date"]["normalized"] == "2026-11-15"
    assert first["cells"]["Total"]["ref"] == "F4"
    assert second["row_number"] == 6 and second["cells"]["Net"]["normalized"] == "1200.50"
    assert second["cells"]["Net"]["raw"] == "1,200.50"
    ambiguous = third["cells"]["Invoice Date"]
    assert ambiguous["type"] == "string" and ambiguous["normalized"] == "03/04/2026"  # not guessed as a date
    assert third["cells"]["Total"]["normalized"] == "-50.00"
    assert third["cells"]["Net"]["type"] == "empty"


def test_legacy_xls_parsing(client, upload_dir):
    fixtures.xls_workbook(upload_dir / "legacy.xls")
    meta = client.post("/validate", json={"path": "legacy.xls"}).json()
    assert meta["valid"] and meta["detected_type"] == "xls" and meta["file_kind"] == "spreadsheet"
    sheets = client.post("/spreadsheet/parse", json={"path": "legacy.xls"}).json()["sheets"]
    assert [s["sheet_name"] for s in sheets] == ["Ledger", "Notes"]
    ledger = sheets[0]
    assert ledger["header_row"] == 3
    assert [c["header"] for c in ledger["columns"]] == ["Invoice No", "Vendor", "Invoice Date", "Net", "VAT", "Total", "Currency"]
    first, second = ledger["rows"]
    assert first["row_number"] == 4 and first["cells"]["Invoice No"]["raw"] == "INV-2026-0042"
    assert first["cells"]["Invoice Date"]["normalized"] == "2026-11-15"  # Excel serial date decoded
    assert first["cells"]["Total"]["ref"] == "F4"
    assert Decimal(second["cells"]["Net"]["normalized"]) == Decimal("1200.50")  # numeric cell, exact value


def test_csv_parsing_with_semicolons(client, upload_dir):
    fixtures.csv_file(upload_dir / "data.csv")
    sheet = client.post("/spreadsheet/parse", json={"path": "data.csv"}).json()["sheets"][0]
    assert sheet["header_row"] == 1 and sheet["row_count"] == 2
    row = sheet["rows"][0]
    assert row["cells"]["Amount"]["normalized"] == "1234.56"
    assert row["cells"]["Date"]["normalized"] == "2026-11-15"
    assert sheet["rows"][1]["row_number"] == 4


def test_corrupted_and_protected_files_are_rejected_cleanly(client, upload_dir):
    """Damaged files must come back as valid=False with a reason, never crash the engine."""
    import io

    import fitz
    from PIL import Image

    good = fixtures.digital_pdf(upload_dir / "good.pdf", pages=4).read_bytes()
    (upload_dir / "truncated.pdf").write_bytes(good[: len(good) // 3])            # valid header, cut off
    (upload_dir / "garbage.pdf").write_bytes(b"%PDF-1.7\n" + bytes(range(256)) * 8)  # header only
    doc = fitz.open(upload_dir / "good.pdf")
    doc.save(upload_dir / "locked.pdf", encryption=fitz.PDF_ENCRYPT_AES_256, user_pw="secret", owner_pw="secret")
    doc.close()
    fixtures.xlsx_workbook(upload_dir / "ok.xlsx")
    xlsx = (upload_dir / "ok.xlsx").read_bytes()
    (upload_dir / "broken.xlsx").write_bytes(xlsx[:200])                           # zip header, broken archive
    buf = io.BytesIO()
    Image.new("RGB", (400, 300), "white").save(buf, format="PNG")
    (upload_dir / "truncated.png").write_bytes(buf.getvalue()[:60])                # PNG header, no image data

    results = {name: client.post("/validate", json={"path": name}) for name in
               ["truncated.pdf", "garbage.pdf", "locked.pdf", "broken.xlsx", "truncated.png"]}
    for name, res in results.items():
        assert res.status_code == 200, name
        body = res.json()
        assert body["valid"] is False, (name, body)
        assert body["reason"], name
    assert results["locked.pdf"].json()["encrypted"] is True
