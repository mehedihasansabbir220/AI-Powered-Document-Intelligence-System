# DocuMind AI — REST API

Base URL: the Next.js app (`http://localhost:3000` in development). All request and response bodies
are JSON unless stated otherwise. Every request body and query string is validated with Zod; unknown
body fields are rejected on write endpoints.

## Conventions

**Authentication.** `POST /api/auth/login` sets an `HttpOnly`, `SameSite=Lax` cookie `documind_session`
(12-hour session; only its SHA-256 is stored server-side). Every other endpoint except `/api/health`
requires it and returns `401 unauthenticated` without it.

**Roles.** `viewer` < `reviewer` < `admin`. Endpoints marked *reviewer* need at least that role and return
`403 forbidden` otherwise. Viewers only ever see documents they own; a document that exists but is not
theirs returns `404`, so its existence is not revealed. Raw model output (`raw_extraction`) is never
returned to viewers.

**Rate limits.** Per user, fixed one-minute window in Redis: `API_RATE_LIMIT_PER_MINUTE` (default 120) for
all endpoints, `UPLOAD_RATE_LIMIT_PER_MINUTE` (default 30) for uploads, and 10 login attempts per minute
per client IP. Exceeding a limit returns `429 rate_limited` with a `Retry-After` header.

**Errors.** Always the same shape, plus an `X-Request-Id` header on every response:

```json
{ "error": { "code": "validation_error", "message": "Request validation failed",
             "details": [{ "path": "total", "message": "Expected a decimal number" }] } }
```

| Status | `code` | When |
|---|---|---|
| 400 | `bad_request`, `validation_error` | Malformed JSON, failed schema validation, unknown fields |
| 401 | `unauthenticated`, `invalid_credentials` | No/expired session, wrong login |
| 403 | `forbidden` | Role too low |
| 404 | `not_found` | Missing, or not visible to this user (also for malformed UUIDs) |
| 409 | `conflict`, `already_processing` | Stale `expected_updated_at`; reprocess while a run is active |
| 413 | `payload_too_large` | Upload over the limit |
| 422 | `unresolved_errors` | Approving an invoice with open validation errors and no reason |
| 429 | `rate_limited` | Rate limit hit |
| 500 | `internal_error` | Unexpected; the body carries `request_id` and no internal detail |

**Money** is returned as decimal strings with four decimal places (`"1250.0000"`), never as floats.
Dates are `YYYY-MM-DD`. Lists are paginated with `page` (from 1) and `page_size`.

---

## Authentication

| Method | Path | Body / response |
|---|---|---|
| `POST` | `/api/auth/login` | `{ email, password }` → `200 { user: { id, email, role, display_name } }` + session cookie |
| `POST` | `/api/auth/logout` | Deletes the session → `{ ok: true }` |
| `GET` | `/api/auth/me` | `{ user }` |

## Documents

### `POST /api/documents/upload` — *reviewer*

`multipart/form-data`, one or more parts named `files` (max 20 per request, each up to `MAX_UPLOAD_MB`,
default 100). Accepted: `.pdf .png .jpg .jpeg .tif .tiff .xlsx .xls .csv`. The file's **content** must match
its extension (magic-byte check); the stored name is a server-generated UUID and the original filename is
sanitized (directories and control characters stripped).

Optional header `Idempotency-Key: <string>`: repeating the request with the same key returns the documents
created the first time instead of creating new ones.

Returns quickly (`202`), before any parsing, with processing queued:

```json
{ "results": [
  { "filename": "invoice.pdf", "status": "accepted", "document_id": "…", "run_id": "…" },
  { "filename": "copy.pdf", "status": "accepted", "document_id": "…", "run_id": "…",
    "warning": "Identical content was already uploaded as document <id>" },
  { "filename": "fake.pdf", "status": "rejected",
    "error": "File content does not match a supported type (signature check failed)" },
  { "filename": "invoice.pdf", "status": "duplicate", "document_id": "…" }
] }
```

`202` if at least one file was accepted; `200` if every file was a repeat of an earlier idempotent upload; `400` otherwise (all rejected, or a mix of rejected and repeats).

### Listing and detail

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/documents` | Query: `page`, `page_size` (≤100), `status`, `kind` (`pdf`/`image`/`spreadsheet`/`csv`), `q` (filename). → `{ data: [document with invoice_count, open_errors], pagination: { page, page_size, total, total_pages } }` |
| `GET` | `/api/documents/:id` | Document with page/invoice counts and recent history. Never includes the storage path. |
| `GET` | `/api/documents/:id/status` | `{ document_id, status, current_stage, progress_percent, page_count, pages_completed, pages_failed, error_message, run_id, stages: [{ stage, status, attempts, started_at, finished_at, error_message }] }` — poll this for live progress. |
| `GET` | `/api/documents/:id/results` | `{ document_id, status, invoices: [invoice with line items and validation errors], comparisons }` |
| `GET` | `/api/documents/:id/pages` | Query `from` (default 1), `limit` (≤50). PDFs/images: `{ kind: "pages", page_count, pages: [{ page_number, status, extraction_method, ocr_confidence, text_content, tables }] }`. Spreadsheets: `{ kind: "sheets", sheets: [{ sheet_name, header_row, columns, rows }] }`, where each cell has its address (`ref`, e.g. `D7`). |
| `GET` | `/api/documents/:id/file` | The original file, streamed privately: `Content-Disposition: inline`, `Cache-Control: private, no-store`, `X-Content-Type-Options: nosniff` and a restrictive CSP. Access is checked like every other endpoint; files are never served from a public path. |

### `POST /api/documents/:id/reprocess` — *reviewer*

Body (optional): `{ "mode": "resume" | "full" }`, default `resume`.

- `resume` keeps finished work: pages already parsed and AI-extracted page ranges (checkpoint) are skipped.
  Use this after a Gemini quota pause.
- `full` starts again from parsing and re-extracts everything. **This replaces the document's invoices,
  including corrected or approved ones** (their `manual_corrections` rows are removed with them; the
  `invoice.corrected` events remain in the audit log). A `resume` run instead skips AI extraction when any
  invoice of the document has been corrected or approved.

`202 { document_id, run_id, mode, status: "queued" }`; `409 already_processing` if a run is active (the
claim is atomic, so two simultaneous requests cannot both start a run).

## Invoices

### `GET /api/invoices/:id`

The invoice with `line_items`, `validation_errors`, `corrections` (newest first), field evidence
(`field_evidence.<field> = { page, quote }`), `source_pages` / `source_sheet` / `source_row`, duplicate link,
and `raw_extraction` (not for viewers).

### `PATCH /api/invoices/:id` — *reviewer*

Any subset of:

```json
{
  "invoice_number": "INV-1", "invoice_date": "2026-11-15", "supplier_name": "…", "customer_name": "…",
  "subtotal": "100.00", "tax": "10.00", "discount": null, "shipping": null, "other_charges": null,
  "total": "110.00", "currency": "USD",
  "line_items": [{ "description": "…", "quantity": "2", "unit_price": "50.00", "amount": "100.00" }],
  "review_status": "approved" | "rejected" | "needs_review",
  "reason": "OCR misread the total",
  "expected_updated_at": "2026-12-12T08:01:14.238Z"
}
```

- Amounts are decimal strings; currencies ISO 4217.
- Each changed field is recorded in `manual_corrections` (old value, new value, reason, user) and in the
  audit log. The invoice is then re-validated, including duplicate checks against other documents.
- `expected_updated_at` (optional) gives optimistic locking: `409 conflict` if someone else changed the
  invoice since you loaded it.
- Approving while validation errors are open requires a `reason`, otherwise `422 unresolved_errors` (the
  field corrections in the same request are still saved).

→ `200 { invoice }` (same shape as `GET`).

## Validation

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/validation-errors` | Query: `page`, `page_size`, `severity` (`error`/`warning`/`info`), `rule_code`, `resolved` (`true`/`false`). → `{ data, by_rule, pagination }`; rows include invoice number, supplier and document name. |
| `POST` | `/api/validation-errors/:id/resolve` — *reviewer* | `{ reason }` (3–1000 chars). Marks it resolved, records who/when, audit-logged. |

Rule codes: `MISSING_INVOICE_NUMBER`, `MISSING_SUPPLIER`, `MISSING_DATE`, `MISSING_CURRENCY`, `MISSING_TOTAL`,
`INVALID_NUMBER`, `INVALID_CURRENCY`, `INVALID_DATE`, `FUTURE_DATE`, `NEGATIVE_AMOUNT`, `SUSPICIOUS_AMOUNT`,
`TOTAL_MISMATCH`, `TOTAL_UNVERIFIABLE`, `TAX_NOT_STATED`, `TAX_EXCEEDS_SUBTOTAL`, `LINE_ITEM_MISMATCH`,
`LINE_ITEMS_SUBTOTAL_MISMATCH`, `LINE_ITEMS_TOTAL_MISMATCH`, `DUPLICATE_INVOICE`, `POSSIBLE_DUPLICATE`.

## Verification

### `POST /api/verification/compare` — *reviewer*

`{ "left_document_id": "…", "right_document_id": "…" }`. They must differ and both must have finished processing (`completed` or `needs_review`), otherwise `400`. When one side
is a spreadsheet it is always placed on the right and the comparison type is `pdf_spreadsheet`; two
PDFs/images give `pdf_pdf` (which also compares line items).

→ `201 { comparison }`:

```json
{ "id": "…", "comparison_type": "pdf_spreadsheet", "outcome": "mismatch",
  "matched_pairs": 1, "discrepancy_count": 1, "unmatched_left": 0, "unmatched_right": 4, "requires_review": true,
  "discrepancies": [{ "match_basis": "invoice_number", "field": "total", "status": "mismatch",
                      "left_value": "1428.0000", "right_value": "1482.0000", "difference": "54.0000",
                      "left_source": { "pages": [1] }, "right_source": { "sheet": "AP Ledger", "row": 5 } }] }
```

Invoices are paired by normalized invoice number; failing that, by supplier + date + total (such pairs
are always marked for review). Amounts match within `AMOUNT_TOLERANCE` (default 0.02).

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/verification/comparisons` | `{ data }`: recent comparisons visible to the user (manual and automatic). |
| `GET` | `/api/verification/comparisons/:id` | One comparison with all discrepancies. |

## Search

### `GET /api/search`

| Param | Meaning |
|---|---|
| `q` | Free text or a natural-language question, e.g. `invoices from Globex above 500 dollars in March 2026` |
| `mode` | `hybrid` (default), `keyword`, `semantic` |
| `supplier`, `customer`, `invoice_number`, `currency`, `status` | Structured filters |
| `date_from`, `date_to` | `YYYY-MM-DD` |
| `min_total`, `max_total` | Numbers |
| `limit` | ≤100, default 25 |

Natural-language queries are parsed deterministically (no AI call) into the same structured filters; the
response shows what was understood so the user can check it:

```json
{ "interpreted": { "text": "globex", "filters": { "supplier": "Globex", "minTotal": 500, "currency": "USD",
                                                   "dateFrom": "2026-03-01", "dateTo": "2026-03-31" } },
  "invoices": [{ "invoice_id": "…", "document_id": "…", "invoice_number": "…", "supplier_name": "…",
                 "total": "…", "currency": "USD", "source": { "pages": [1] } }],
  "passages": [{ "document_id": "…", "page_number": 3, "snippet": "…<b>Globex</b>…", "match": "keyword" },
               { "document_id": "…", "page_number": 7, "snippet": "…", "match": "semantic", "score": 0.81 }],
  "semantic_available": true }
```

Semantic search embeds the query with the local model through the document engine. If the engine is
unreachable the endpoint still answers with keyword results and `semantic_available: false`.

## Processing

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/processing/jobs` | Query: `status` (`queued`, `running`, `completed`, `failed`, `rate_limited`, `skipped`, `dead_letter`), `page`, `page_size`. → `{ data, queue }`: one row per stage per run, plus live BullMQ counts (`waiting`, `active`, `delayed`, `failed`, `completed`). |
| `GET` | `/api/processing/jobs/:id` | One stage with attempts, checkpoint, timings, error. |

## Dashboard, settings, health

| Method | Path | Notes |
|---|---|---|
| `GET` | `/api/dashboard` | Live counts from the database: documents by status, invoices by review status, open errors, totals per currency, recent documents, most frequent validation errors. |
| `GET` | `/api/settings` | Effective non-secret configuration: model name, free-tier guard, limits, batch sizes. Never returns keys or connection strings. |
| `GET` | `/api/health` | No auth. `200 { status: "ok", checks: { database, redis } }` or `503` with `status: "degraded"`. |

---

## Internal: document engine (FastAPI)

Only called by the worker and the web server, bound to `127.0.0.1`. When `DOCUMENT_ENGINE_TOKEN` is set,
every request needs the header `x-engine-token: <token>`. `path` is the storage key inside `UPLOAD_DIR`;
anything resolving outside it is refused.

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/health` | Liveness |
| `POST` | `/validate` | `{ path }` → `{ valid, detected_type, file_kind, mime_type, page_count, … }` (signature, encryption and corruption check) |
| `POST` | `/pdf/pages` | `{ path, start_page, end_page, extract_tables }` (≤200 pages per call) → `{ page_count, pages, elapsed_ms }` with per-page status (`text_extracted`, `needs_ocr`, `empty`, `failed`), text, blocks with bounding boxes, tables |
| `POST` | `/ocr/pages` | `{ path, kind: "pdf" \| "image", pages }` (≤50 pages) → OCR text, confidence and boxes for scanned PDF pages or image frames |
| `POST` | `/spreadsheet/parse` | `{ path }` → sheets with detected header row, typed columns and cell references |
| `POST` | `/embed` | `{ texts }` (≤256) → 384-dimension vectors from `BAAI/bge-small-en-v1.5` |
