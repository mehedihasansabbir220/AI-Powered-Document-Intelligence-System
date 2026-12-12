from decimal import Decimal

from app.processors.normalize import parse_date, parse_number


def test_parse_number_formats():
    assert parse_number("1,234.56") == Decimal("1234.56")
    assert parse_number("1.234,56") == Decimal("1234.56")
    assert parse_number("$ 99.10") == Decimal("99.10")
    assert parse_number("(50.00)") == Decimal("-50.00")
    assert parse_number("USD 3,300.00") == Decimal("3300.00")
    assert parse_number("abc") is None
    assert parse_number(float("nan")) is None


def test_parse_date_never_guesses_ambiguous():
    assert parse_date("2026-11-15") == "2026-11-15"
    assert parse_date("15/11/2026") == "2026-11-15"
    assert parse_date("11/15/2026") == "2026-11-15"
    assert parse_date("03/04/2026") is None
    assert parse_date("15 Nov 2026") == "2026-11-15"
    assert parse_date("not a date") is None


def test_pdf_text_lookalikes_are_normalized():
    from app.processors.pdf import clean_text

    assert clean_text("Invoice No: INV­2026­0042") == "Invoice No: INV-2026-0042"
    assert clean_text("Total − ﬁnal​") == "Total - final"
    assert clean_text("Café €1,234.56") == "Café €1,234.56"  # real characters untouched
