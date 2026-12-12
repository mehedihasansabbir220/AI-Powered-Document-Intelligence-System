# DocuMind AI — Test results

Run on 12 December 2026, Apple M2 / 16 GB, Node 22, Python 3.12, Postgres 16 + Redis in Docker.

| Suite | Command | Result | Time |
|---|---|---|---|
| TypeScript unit tests | `pnpm test:web` | **29 / 29 passed** (5 files) | 0.9 s |
| API + pipeline integration tests (real Postgres and Redis) | `pnpm test:integration` | **26 / 26 passed** (2 files) | 2.3 s |
| Document engine tests, including real PaddleOCR | `pnpm test:engine` | **21 / 21 passed** | 26.2 s |
| Type check | `pnpm typecheck` | passed | |
| Production build | `pnpm build:web` | passed | |
| **Total** | | **76 / 76 passed** | |

The Gemini API is never called by the test suites: the provider is tested against a mocked HTTP layer,
and the pipeline tests use a scripted extraction provider. Real Gemini calls are made only by the
evaluation (`docs/EVALUATION_REPORT.md`).

## Coverage by assignment area

| Area (Task 7) | Tests |
|---|---|
| **Document processing** | Signature detection for every supported type; page-level PDF text extraction; scanned pages flagged for OCR; page range limits; path-traversal rejection; PDF text normalization |
| **OCR** | PNG, JPEG, TIFF, multi-frame TIFF; skewed + noisy scanned PDF; deskew estimate; adaptive preprocessing; low-contrast scan enhancement (all with real PaddleOCR) |
| **Spreadsheet parsing** | Multi-sheet XLSX with header detection and cell references; legacy XLS; semicolon CSV with European number format; ambiguous dates left as text |
| **AI extraction** | Free-tier allow-list guard; key sent only in a header; schema validation and bounded repair; quota exhaustion (non-retryable); per-minute rate limits honouring `retryDelay`; timeouts and 5xx; pipeline extraction, cross-chunk merge, checkpoint and resume |
| **Validation** | Missing fields; totals within tolerance only; exact decimal arithmetic; line items vs subtotal; discount and shipping; negative/invalid/suspicious amounts; currency and future dates; review routing; duplicate keys; order-independent duplicate detection |
| **Cross-verification** | PDF vs PDF (fields and line items), PDF vs spreadsheet, missing values, no matching on similar text alone, fallback matching flagged for review |
| **API endpoints** | Login and sessions; RBAC (viewer cannot upload/correct); upload validation, idempotency and private storage; viewer isolation (documents, files, search, comparisons); status; content preview; corrections with audit trail, optimistic locking and approval rules; compare; keyword and natural-language search; dashboard |
| **Failure scenarios** | Corrupted files (truncated PDF, header-only PDF, password-protected PDF, broken XLSX, truncated PNG); file content not matching its extension; Gemini quota exhausted mid-document (pause and resume from checkpoint); model not on the free-tier list; transient failures retried then dead-lettered; duplicate job deliveries; superseded and cancelled runs stop calling the AI |

## Full list

### TypeScript unit tests (29)

```text
gemini.test.ts      refuses non-allow-listed models and disabled free-tier guard
                    returns schema-validated output and sends the key only in a header
                    repairs malformed output within a bounded number of attempts
                    classifies free-tier quota exhaustion as non-retryable
                    waits out a per-minute 429 using the server's retryDelay, with bounded retries
                    classifies per-minute 429, 5xx and timeouts as retryable
financial.test.ts   passes a consistent invoice
                    detects missing required fields
                    detects incorrect totals beyond tolerance only
                    uses exact decimal arithmetic (no float drift)
                    validates line items qty x unit price and sum vs subtotal
                    accounts for discount and shipping when present
                    flags negative, invalid and suspicious amounts
                    flags invalid currency, future dates and unverifiable totals
                    routes uncertain fields and conflicts to review
nlQuery.test.ts     parses the reference example
                    parses ranges, months, currencies and review status
                    keeps the remaining free text for semantic ranking
compare.test.ts     matches identical PDFs
                    reports field-level amount discrepancies with differences
                    detects line item differences in PDF vs PDF
                    compares PDF vs spreadsheet rows without requiring customer or line items
                    flags missing values on one side
                    does not match on similar text alone
                    falls back to supplier+date+total and requires review
duplicates.test.ts  normalizes supplier and invoice number
                    produces equal keys for formatting variants
                    differs when any material field differs
                    never keys incomplete invoices
```

### Integration tests (26)

```text
api.test.ts
  authentication    rejects unauthenticated requests and bad credentials
                    issues an httpOnly session cookie on valid login
                    forbids viewers from uploading or correcting
  uploads           accepts valid files quickly, stores them privately and enqueues processing
                    rejects files whose content does not match their extension, and unsupported types
  access/status     restricts viewers to their own documents
                    reports status, never exposes storage paths, and blocks concurrent reprocessing
  preview           returns sheet rows with cells and original row numbers, and page text for PDFs
  corrections       records field corrections, re-validates and audits
                    validates input, enforces optimistic concurrency and blocks approval with open errors
                    hides raw model output from viewers
                    does not report a conflict after a refused approval or a background re-check
  verification      compares a PDF against a ledger on demand
  and search        searches by keyword and natural-language filters with source references
                    never reveals another user's document through an automatic comparison
                    serves live dashboard figures (no mock data)
pipeline.test.ts
  end to end        extracts, validates with Decimal, detects duplicates and verifies automatically
                    never treats similar-but-different invoices as exact duplicates
                    flags duplicates independently of the order documents finish validation
                    does not flag the original as a possible duplicate of an exact later copy; stores discounts positive
                    stops AI extraction between requests when the run is cancelled
                    maps spreadsheet ledgers deterministically and reconciles PDF vs Excel
  quota             pauses with a saved checkpoint, does not retry, and resumes only missing chunks
                    continues without AI when the model is not on the free-tier allow-list
  job failures      retries transient failures, then dead-letters and fails the document
                    treats duplicate deliveries and superseded runs as idempotent no-ops
```

### Document engine tests (21)

```text
test_engine_api.py  test_health
                    test_validate_detects_signatures
                    test_path_traversal_rejected
                    test_digital_pdf_page_level_extraction
                    test_scanned_pdf_flagged_for_ocr
                    test_page_range_capped
                    test_xlsx_multi_sheet_parsing
                    test_legacy_xls_parsing
                    test_csv_parsing_with_semicolons
                    test_corrupted_and_protected_files_are_rejected_cleanly
test_normalize.py   test_parse_number_formats
                    test_parse_date_never_guesses_ambiguous
                    test_pdf_text_lookalikes_are_normalized
test_ocr.py         test_image_ocr[PNG], test_image_ocr[JPEG], test_image_ocr[TIFF]
                    test_scanned_pdf_ocr_with_skew_and_noise
                    test_multi_frame_tiff
                    test_deskew_estimate
                    test_preprocessing_is_adaptive
                    test_low_contrast_scan_gets_enhanced_and_read
```

## Not covered by automated tests

- Browser-level UI tests (the UI was exercised manually and through its API).
- Load and concurrency tests with many simultaneous users.
- A full 1,000-page run through AI extraction (parsing and OCR were measured; see the evaluation report).
