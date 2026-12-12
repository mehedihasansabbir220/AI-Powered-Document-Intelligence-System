# DocuMind AI — Database schema

PostgreSQL 16 with the `vector` (pgvector), `pgcrypto` and `pg_trgm` extensions. The schema lives in
[`infra/migrations/001_initial_schema.sql`](../infra/migrations/001_initial_schema.sql) and is applied by
`pnpm db:migrate`, which records applied files in `schema_migrations`.

Every mutable table has `created_at` / `updated_at` columns kept current by the `set_updated_at` trigger.
Money is `numeric(18,4)` everywhere; the application reads it as a string and computes with `decimal.js`,
so no amount ever passes through a floating-point number.

## Entity relationships

```mermaid
erDiagram
  users ||--o{ documents : owns
  users ||--o{ sessions : has
  users ||--o{ manual_corrections : makes
  documents ||--o{ document_pages : "split into"
  documents ||--o{ document_sheets : "split into"
  documents ||--o{ invoices : contains
  documents ||--o{ processing_jobs : "processed by"
  documents ||--o{ processing_history : "audited in"
  documents ||--o{ document_embeddings : "indexed as"
  documents ||--o{ document_comparisons : "left / right of"
  invoices ||--o{ invoice_line_items : has
  invoices ||--o{ validation_errors : raises
  invoices ||--o{ manual_corrections : "corrected by"
  invoices |o--o{ invoices : "duplicate_of"
  document_comparisons ||--o{ comparison_discrepancies : lists
  invoices ||--o{ comparison_discrepancies : "left / right invoice"
```

## Tables

### Identity

| Table | Purpose | Notes |
|---|---|---|
| `users` | Accounts | `role` is `admin`, `reviewer` or `viewer`. Unique on `lower(email)`. `password_hash` is scrypt (`scrypt$N$r$p$salt$hash`). |
| `sessions` | Login sessions | Only the SHA-256 of the session token is stored (`token_hash`), never the token itself. 12-hour expiry. |

### Documents and their content

| Table | Purpose | Notes |
|---|---|---|
| `documents` | One uploaded file | `storage_key` is server-generated (`YYYY/MM/<uuid>.<ext>`), never the user's filename. `sha256` of the bytes. `status`: `uploaded → queued → processing → completed / needs_review / failed / rate_limited`. `current_stage`, `pages_completed`, `pages_failed`, `progress_percent` drive the live progress UI. `metadata` holds `current_run_id`, the AI extraction checkpoint (`ai_checkpoint.chunks`, keyed by page range) and parsing details. Unique `(owner_id, idempotency_key)` makes upload retries safe. |
| `document_pages` | One PDF page or image frame | `status`: `pending`, `text_extracted`, `needs_ocr`, `ocr_completed`, `empty`, `failed`. `extraction_method` is `text_layer` or `ocr`; `ocr_confidence` is the mean recognition score. `blocks` keeps text blocks with bounding boxes, `tables` keeps pdfplumber tables. `search_vector` is a generated `tsvector`. Unique `(document_id, page_number)`, so re-parsing a page overwrites it instead of duplicating it. |
| `document_sheets` | One spreadsheet sheet / CSV | `header_row` is the detected header (1-based), `columns` lists `{index, letter, header, inferred_type}`, `rows` lists `{row_number, cells: {header: {raw, normalized, type, ref}}}` where `ref` is the cell address such as `D7`. |

### Extracted financial data

| Table | Purpose | Notes |
|---|---|---|
| `invoices` | One invoice found in a document, or one ledger row | `source_kind` is `document` (AI extraction) or `ledger_row` (deterministic spreadsheet mapping). Provenance: `source_pages`, `source_sheet`, `source_row`, plus `field_evidence` (quote + page per field). `missing_fields`, `uncertain_fields` and `conflicts` come from the extraction. `invoice_number_normalized` / `supplier_normalized` are used for matching and duplicate detection. `review_status`: `pending`, `auto_approved`, `needs_review`, `corrected`, `approved`, `rejected`. `duplicate_key` is a SHA-256 over supplier, number, date, currency and total; `duplicate_of_invoice_id` points at the original. `raw_extraction` keeps the model response and is never sent to viewers. Unique `(document_id, source_kind, source_index)` makes re-extraction an upsert. |
| `invoice_line_items` | Line items | `quantity`, `unit_price`, `amount`, `source_page`. |
| `validation_errors` | Rule violations per invoice | `rule_code` (for example `TOTAL_MISMATCH`, `DUPLICATE_INVOICE`), `severity` (`error`, `warning`, `info`), `expected_value` / `actual_value`. Resolution is recorded with `is_resolved`, `resolved_by`, `resolved_at`; re-validation replaces open errors but keeps resolved ones. |

### Verification

| Table | Purpose | Notes |
|---|---|---|
| `document_comparisons` | One comparison of two documents | `comparison_type`: `pdf_pdf`, `pdf_spreadsheet`, `generic`. `outcome`: `match`, `mismatch`, `partial`, `no_match`. `triggered_by`: `manual` or `automatic` (the pipeline compares documents that share invoice numbers). Counts of matched pairs, discrepancies and unmatched invoices on each side. |
| `comparison_discrepancies` | Field-level result | `match_basis` is `invoice_number` or `supplier_date_total` (fallback, always flagged for review). `status`: `match`, `mismatch`, `missing_left`, `missing_right`, `unmatched`. `difference` for amounts. `left_source` / `right_source` point back to the page or cell. |

### Processing and audit

| Table | Purpose | Notes |
|---|---|---|
| `processing_jobs` | One pipeline stage of one run | `stage` is one of the 10 stages (`DOCUMENT_UPLOAD` … `COMPLETION`); `status`: `queued`, `running`, `completed`, `failed`, `rate_limited`, `skipped`, `dead_letter`. `queue_job_id` is the BullMQ job id (`<run_id>__<stage>`). Unique `(run_id, stage)` makes enqueueing idempotent. `attempts`, `checkpoint`, `error_message`, timings. |
| `processing_history` | Append-only audit log | Who (`actor_id`, `actor_type` user/system) did what (`event_type`: `auth.login`, `document.uploaded`, `document.viewed`, `run.started`, `run.finished`, `stage.retry`, `stage.failed_non_critical`, `stage.dead_letter`, `ai.quota_exhausted`, `invoice.corrected` (includes review-status changes), `validation.resolved`, `comparison.created`) and when. The application never updates or deletes rows. |
| `manual_corrections` | Every field a reviewer changed | `field`, `old_value`, `new_value`, `reason`, `user_id`. |

### Search

| Table | Purpose | Notes |
|---|---|---|
| `document_embeddings` | Semantic search chunks | `embedding vector(384)` from the local `BAAI/bge-small-en-v1.5` model; `source_type` `page`, `sheet` or `invoice`; HNSW index with cosine distance. Unique `(document_id, chunk_index)`. |

Keyword search uses the generated `tsvector` columns on `document_pages`, `document_sheets` and `invoices`
(GIN indexes; invoice numbers and suppliers weighted `A`, customers `B`) and trigram similarity on
`supplier_normalized` for misspelled supplier names.

## Integrity and safety rules enforced by the database

- Enumerated states are `CHECK` constraints, so an invalid status cannot be written.
- Deleting a document cascades to its pages, sheets, invoices, jobs, embeddings and comparisons. Users
  cannot be deleted while they own documents or corrections (`ON DELETE RESTRICT`), which preserves the audit trail.
- `UNIQUE` keys on `(document_id, page_number)`, `(document_id, source_kind, source_index)`,
  `(run_id, stage)` and `(owner_id, idempotency_key)` make retries and re-processing idempotent.
- `document_comparisons` rejects comparing a document with itself.

## Indexes worth knowing

| Index | Serves |
|---|---|
| `documents (owner_id, created_at DESC)` | Document list, viewer isolation |
| `invoices (invoice_number_normalized)`, `invoices (duplicate_key)` | Duplicate detection, automatic verification |
| `invoices USING gin (supplier_normalized gin_trgm_ops)` | Fuzzy supplier search |
| `invoices (invoice_date)`, `invoices (total)` | Natural-language range filters ("above 500 dollars in March") |
| `document_embeddings USING hnsw (embedding vector_cosine_ops)` | Semantic search |
| `validation_errors (severity, is_resolved)` | Review queue |
