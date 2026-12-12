"""Deterministic value normalization. Ambiguous values are never guessed."""
from __future__ import annotations

import datetime as dt
import math
import re
from decimal import Decimal, InvalidOperation
from typing import Any

_CURRENCY_CHARS = re.compile(r"[\s$€£¥₹]|USD|EUR|GBP|INR|JPY|BDT|AUD|CAD|SGD|AED", re.IGNORECASE)
_NUMERIC = re.compile(r"^[+-]?(\d+|\d{1,3}(,\d{3})+)(\.\d+)?$")
_NUMERIC_EU = re.compile(r"^[+-]?(\d+|\d{1,3}(\.\d{3})+)(,\d+)$")

_DATE_FORMATS_UNAMBIGUOUS = (
    "%Y-%m-%d", "%Y/%m/%d", "%Y.%m.%d", "%d %b %Y", "%d %B %Y", "%b %d %Y", "%B %d %Y",
    "%b %d, %Y", "%B %d, %Y", "%d-%b-%Y", "%d-%B-%Y", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d %H:%M:%S",
)


def parse_number(value: Any) -> Decimal | None:
    if value is None:
        return None
    if isinstance(value, bool):
        return None
    if isinstance(value, (int,)):
        return Decimal(value)
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return None
        return Decimal(repr(value))
    if isinstance(value, Decimal):
        return value
    text = str(value).strip()
    if not text:
        return None
    negative = text.startswith("(") and text.endswith(")")
    text = text.strip("()")
    text = _CURRENCY_CHARS.sub("", text)
    if text.endswith("-"):
        negative, text = True, text[:-1]
    try:
        if _NUMERIC.match(text):
            num = Decimal(text.replace(",", ""))
        elif _NUMERIC_EU.match(text):
            num = Decimal(text.replace(".", "").replace(",", "."))
        else:
            return None
    except InvalidOperation:
        return None
    return -num if negative else num


def parse_date(value: Any) -> str | None:
    """Return ISO date (YYYY-MM-DD) or None when unparseable or ambiguous (e.g. 03/04/2026)."""
    if value is None:
        return None
    if isinstance(value, dt.datetime):
        return value.date().isoformat()
    if isinstance(value, dt.date):
        return value.isoformat()
    if hasattr(value, "to_pydatetime"):
        try:
            return value.to_pydatetime().date().isoformat()
        except (ValueError, AttributeError):
            return None
    text = str(value).strip()
    if not text:
        return None
    for fmt in _DATE_FORMATS_UNAMBIGUOUS:
        try:
            return dt.datetime.strptime(text, fmt).date().isoformat()
        except ValueError:
            continue
    m = re.match(r"^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$", text)
    if m:
        a, b, year = int(m.group(1)), int(m.group(2)), int(m.group(3))
        try:
            if a > 12 >= b:
                return dt.date(year, b, a).isoformat()   # day-first
            if b > 12 >= a:
                return dt.date(year, a, b).isoformat()   # month-first
            if a == b:
                return dt.date(year, a, b).isoformat()
        except ValueError:
            return None
        return None  # ambiguous: do not guess
    return None


def normalize_cell(value: Any) -> tuple[Any, str, Any]:
    """Return (raw, type, normalized) for a spreadsheet cell."""
    if value is None or (isinstance(value, float) and math.isnan(value)):
        return None, "empty", None
    if isinstance(value, str) and not value.strip():
        return value, "empty", None
    if isinstance(value, (dt.date, dt.datetime)) or hasattr(value, "to_pydatetime"):
        iso = parse_date(value)
        return (iso if iso else str(value)), ("date" if iso else "string"), iso
    if isinstance(value, (int, float, Decimal)) and not isinstance(value, bool):
        num = parse_number(value)
        raw = value if not isinstance(value, Decimal) else str(value)
        return raw, "number", (str(num) if num is not None else None)
    text = str(value).strip()
    iso = parse_date(text)
    if iso and re.search(r"[-/.\s]", text):
        return text, "date", iso
    num = parse_number(text)
    if num is not None:
        return text, "number", str(num)
    return text, "string", text
