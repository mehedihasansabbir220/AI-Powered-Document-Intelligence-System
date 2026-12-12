# DocuMind AI — Technical decisions

Each entry says what was decided, why, and what it costs. Where a decision was forced by something
that went wrong during the build, that is stated.

## 1. The AI only reads; deterministic code decides

**Decision.** Gemini is used for one job: turning document text into structured invoice fields. Every
arithmetic check, duplicate decision, comparison verdict and search filter is plain TypeScript with
`decimal.js`.

**Why.** Language models are good at reading messy layouts and poor at guaranteeing arithmetic or
consistency. Keeping them out of the decisions means an extraction mistake is caught by a rule instead of
being trusted. The evaluation shows this working: when the model copied a line item into `shipping`, the
`TOTAL_MISMATCH` rule sent the invoice to review (see `EVALUATION_REPORT.md`).

**Cost.** Rules have to be written and maintained for each check.

## 2. Gemini free tier only, enforced in code

**Decision.** `GeminiProvider` refuses to start unless `GEMINI_FREE_TIER_ONLY=true` and `GEMINI_MODEL` is in
`GEMINI_FREE_TIER_MODELS`. There is no second provider and no fallback path. A daily quota error
(`quotaId` containing `PerDay`, or `limit: 0`) is classified as `quota_exhausted` and is **not** retried:
the document goes to `rate_limited` and can be resumed later from its checkpoint. A per-minute 429 is
retried by the job's exponential backoff (10 s, then 20 s); if it is still limited on the third attempt the
document is paused as `rate_limited` in the same way. Page ranges already extracted are never requested again. Requests are spaced by
`GEMINI_MIN_INTERVAL_MS` (default 4 s) across the whole worker process.

**Why.** The brief prohibits paid inference and any silent fallback. Enforcing it at construction time means
a misconfigured model name fails loudly before any document text leaves the machine.

**Cost.** Free-tier quotas cap throughput (about 15 requests/minute at the default spacing), and free-tier
content may be used by Google to improve its products, so only synthetic or anonymized documents should be
processed.

## 3. REST call instead of the Gemini SDK

**Decision.** `fetch` against `…/v1beta/models/{model}:generateContent`, with the key in the
`x-goog-api-key` header, `responseMimeType: application/json`, a `responseSchema`, and `temperature: 0`.

**Why.** One small, auditable function, no SDK version churn, full control over timeouts
(`AbortController`), error classification and what gets logged (never the key, never document text).

## 4. Structured output is validated again, with one repair attempt

**Decision.** Even with `responseSchema`, every response is parsed and validated with Zod. On failure the
model gets the validation errors once and is asked to return corrected JSON; a second failure is a
`malformed_output` error and the stage fails without retry loops.

**Why.** Schema-constrained output is reliable but not guaranteed; a bounded repair avoids both silent
bad data and unbounded quota use.

## 5. Text, not images, is sent to the model

**Decision.** The document engine produces text (PDF text layer or OCR) per page, plus pdfplumber tables.
Gemini receives page text with explicit `<<<PAGE n>>>` markers, at most `GEMINI_MAX_PAGES_PER_REQUEST`
(6) pages or `GEMINI_MAX_CHARS_PER_REQUEST` (40,000) characters per request.

**Why.** Text keeps requests small (more pages per free-tier request), makes every extracted value
traceable to a page and quote, and lets the same text feed keyword and semantic search. Page markers let
the model report `source_pages` and evidence.

**Cost.** Information only visible in the image (stamps, handwriting, logos, layout cues) is lost. A `€`
that OCR does not read becomes an unknown currency (seen in the evaluation).

## 6. Local OCR: PaddleOCR 3 (PP-OCRv5 mobile)

**Decision.** PaddleOCR 3.3.3 on paddlepaddle 3.2.2, CPU, PP-OCRv5 mobile detection/recognition models.
Scanned pages are rendered at 200 DPI. Preprocessing is adaptive: pages are only denoised when measured
noise (MAD of `gray − medianBlur`) exceeds 1.5, contrast is only stretched when the p1–p99 range is under
100, and skew is corrected from `minAreaRect`.

**Why.** No paid OCR is allowed. PaddleOCR 2.x with paddlepaddle 2.6.2 hung on Apple M2, and the 3.0/2.10
combination crashed in the allocator; 3.3.3/3.2.2 was the first stable pairing. Unconditional
denoise + CLAHE made clean scans *worse* (a hyphen in an invoice number was misread), so preprocessing is
applied only when measurements say it helps.

**Cost.** CPU OCR is the slowest stage (median 6.5 s per OCR stage for the mostly one-page scans in the
evaluation, while other documents competed for the same CPU).

## 7. Local embeddings: `BAAI/bge-small-en-v1.5` via fastembed

**Decision.** 384-dimension embeddings computed in the document engine (ONNX, CPU), stored in pgvector
with an HNSW cosine index.

**Why.** Paid embedding APIs are prohibited. bge-small is a small open model with good English retrieval
quality that runs comfortably on CPU. Search degrades to keyword-only (`semantic_available: false`) if the engine is down.

## 8. Separate Python document engine

**Decision.** FastAPI service for PDF/OCR/spreadsheet work; the Node worker orchestrates it over HTTP on
`127.0.0.1`, optionally with a shared token. It only reads files inside `UPLOAD_DIR`.

**Why.** The best libraries for this (PyMuPDF, pdfplumber, PaddleOCR, pandas/openpyxl) are Python. Keeping
them behind a narrow API keeps the web app free of native dependencies and lets OCR scale separately.

## 9. A BullMQ job per stage, with database state as the source of truth

**Decision.** Each of the 10 stages is its own BullMQ job with a deterministic id `<runId>__<stage>`; the
stage outcome is recorded in `processing_jobs` (unique `(run_id, stage)`) before the next stage is
enqueued. 3 attempts with exponential backoff (10 s base). Non-critical stages (cross-document
verification, embeddings) may fail without failing the document. Exhausted retries go to
`dead_letter` plus a `documind-dead-letter` queue. Stage timeouts range from 1 minute (completion) to 4 hours
(OCR, AI extraction).

**Why.** A crash or redeploy resumes at the failed stage, not from scratch; duplicate enqueues are no-ops;
progress per stage is visible in the UI. A run id stored on the document (`metadata.current_run_id`) makes
jobs from a superseded run exit immediately.

## 10. Page-level processing and checkpoints for large PDFs

**Decision.** Parsing runs in batches of `PAGE_BATCH_SIZE` (25) pages, `PAGE_BATCH_CONCURRENCY` (2) at a
time; pages are upserted as they finish and a failed page is recorded without failing the document. OCR
runs in batches of `OCR_BATCH_SIZE` (4). AI extraction stores each finished page-range in
`documents.metadata.ai_checkpoint`; `resume` skips finished ranges. Invoices that span a chunk boundary
are merged by normalized invoice number, and disagreeing values are recorded as conflicts.

**Why.** A 1,000-page PDF must not be held in memory, and losing quota halfway must not mean paying the
whole cost again.

## 11. Duplicate detection is defined by upload order and serialized

**Decision.** The "original" is the invoice from the earliest-uploaded document; later invoices with the
same SHA-256 key (supplier, number, date, currency, total) are `DUPLICATE_INVOICE` (error), and invoices
with the same supplier and number but different details are `POSSIBLE_DUPLICATE` (warning). Exact later
copies do not mark the original. Validation runs under a Postgres advisory lock and re-checks related
invoices in other documents.

**Why.** Found in end-to-end testing: with two workers, the verdict depended on which document finished
first, and two simultaneous documents could each miss the other. Upload order is stable across
reprocessing, unlike row timestamps.

## 12. Money as `numeric(18,4)` and strings

**Decision.** Postgres `numeric`, read as strings (custom type parser), computed with `decimal.js`, sent to
clients as strings. Amount comparisons use `AMOUNT_TOLERANCE` (0.02). Discounts are stored as the positive
amount deducted, whatever sign the document prints.

**Why.** `0.1 + 0.2 !== 0.3` is not acceptable in finance.

## 13. Dates and currencies are never guessed

**Decision.** An ambiguous date (`03/04/2026`) is null with both readings recorded as a conflict; a bare
`$` is a null currency marked uncertain. The engine's own date parser follows the same rule for
spreadsheets.

**Why.** A confidently wrong date or currency is worse than a visible gap: the gap is routed to review,
the wrong value is not.

## 14. Text-layer normalization

**Decision.** PDF text is cleaned of look-alike code points before use: non-breaking spaces become spaces,
soft hyphens (U+00AD) and Unicode minus/hyphen variants become `-`, ligatures are expanded, zero-width
characters are removed.

**Why.** Found while building the evaluation set: PDFs with embedded TrueType fonts often map the hyphen
glyph to U+00AD, so `INV-2026-0042` was extracted as `INV­2026­0042`, which breaks matching and
search.

## 15. Sessions in Postgres, not JWTs

**Decision.** A random 32-byte token in an `HttpOnly`, `SameSite=Lax` cookie; only its SHA-256 is stored.
Passwords use scrypt (N=16384, r=8, p=1).

**Why.** Logout and role changes take effect immediately, and a database leak does not reveal live tokens.

## 16. Natural-language search is parsed, not generated

**Decision.** A deterministic parser turns questions like "invoices from Globex above 500 dollars in March"
into filters, and the response shows the interpretation.

**Why.** No AI quota is spent per search, results are reproducible, and the user can see exactly why a
result matched.

## 17. Local development ports

Postgres is mapped to host port **5434** (`POSTGRES_HOST_PORT`), because a locally installed Postgres
commonly occupies 5432 and the app would silently connect to the wrong server. Next.js only reads
`apps/web/.env`, so the server loads the repository-root `.env` itself (`loadRootEnv`), making one `.env`
serve the web app, the worker and the scripts.

## Rejected alternatives

| Option | Why not |
|---|---|
| Sending page images to Gemini | Larger requests (fewer pages per free-tier request), weaker traceability, and OCR is needed for search anyway. |
| Letting the model compute or verify totals | Not reliable enough for finance; deterministic rules are cheap and exact. |
| Tesseract | Not evaluated: the brief specifies PaddleOCR, which also returns per-line confidence and boxes used for evidence. |
| One long-running job per document | A crash would restart the whole document; no per-stage visibility. |
| Vector-only search | Invoice numbers and amounts need exact matching; semantic search complements keyword search rather than replacing it. |
