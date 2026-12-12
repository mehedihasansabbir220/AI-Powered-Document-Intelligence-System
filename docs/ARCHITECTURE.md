# DocuMind AI — Architecture

## Overview

```mermaid
flowchart LR
  subgraph Browser
    UI[Next.js pages<br/>dashboard, upload, review, compare, search, jobs]
  end
  subgraph Web["Next.js app (Node)"]
    API[Route handlers<br/>auth, RBAC, rate limits, Zod]
  end
  subgraph Worker["Pipeline worker (Node, BullMQ)"]
    W[Stage processors]
    AI[Gemini adapter<br/>free-tier guard]
    RULES[Validation, duplicates,<br/>reconciliation]
  end
  subgraph Engine["Document engine (Python, FastAPI, 127.0.0.1)"]
    PDF[PyMuPDF + pdfplumber]
    OCR[PaddleOCR 3<br/>PP-OCRv5 mobile]
    SHEET[pandas / openpyxl / xlrd]
    EMB[fastembed<br/>bge-small-en-v1.5]
  end
  PG[(PostgreSQL 16<br/>+ pgvector)]
  R[(Redis)]
  FS[(Private file storage<br/>UPLOAD_DIR)]
  GEM[Gemini API<br/>free tier]

  UI -- cookie session --> API
  API --> PG
  API --> FS
  API -- enqueue --> R
  R -- jobs --> W
  W --> PG
  W -- HTTP + token --> Engine
  Engine --> FS
  W --> AI --> GEM
  W --> RULES --> PG
  API -- query embedding --> EMB
```

Four processes run locally: the Next.js app (UI + REST API), the pipeline worker, the Python document
engine and the Postgres/Redis containers. Uploaded files never leave the machine except as **extracted
text** sent to Gemini.

## Responsibilities

| Component | Owns | Does not do |
|---|---|---|
| **Next.js app** (`apps/web/src/app`) | Pages, REST API, sessions, roles, rate limiting, upload validation (size, extension, magic bytes), private file serving, manual corrections, manual comparisons, search | Any parsing, OCR or AI calls (uploads return before processing starts) |
| **Worker** (`apps/web/src/worker`, `src/server/pipeline`) | The 10-stage pipeline, retries, checkpoints, dead-lettering, Gemini calls, validation rules, automatic cross-document verification, embedding storage | Serving users |
| **Document engine** (`services/document-engine`) | File-type validation, PDF text/blocks/tables per page range, page rendering + OCR, spreadsheet/CSV parsing with cell references, embeddings | Business rules, database access |
| **PostgreSQL** | System of record: documents, pages, invoices, errors, comparisons, jobs, audit log, embeddings | — |
| **Redis** | BullMQ queues (`documind-pipeline`, `documind-dead-letter`), rate-limit counters | Durable state (losing Redis loses only queued work, which `reprocess` restores) |

## Processing pipeline

```mermaid
flowchart TD
  U[1 DOCUMENT_UPLOAD<br/>stored, hashed, run created] --> V[2 DOCUMENT_VALIDATION<br/>signature, encryption, page count]
  V --> P[3 DOCUMENT_PARSING<br/>pages in batches of 25 / sheets]
  P --> O[4 OCR_PROCESSING<br/>pages without a text layer, images]
  O --> A[5 AI_EXTRACTION<br/>Gemini, ≤6 pages per request, checkpointed]
  A --> F[6 FINANCIAL_VALIDATION<br/>decimal rules, duplicates]
  F --> X[7 CROSS_DOCUMENT_VERIFICATION<br/>auto-compare documents sharing invoice numbers]
  X --> E[8 EMBEDDING_GENERATION<br/>local model]
  E --> I[9 INDEXING<br/>search summary]
  I --> C[10 COMPLETION<br/>completed / needs_review / failed]
  A -. daily quota exhausted .-> RL[rate_limited<br/>resume later from checkpoint]
  P -. retries exhausted .-> DLQ[dead_letter]
```

- Each stage is a separate BullMQ job with the id `<runId>__<stage>` and a row in `processing_jobs`. A stage
  records its outcome before the next one is enqueued, so a worker crash resumes at the interrupted stage.
- Spreadsheets skip OCR and AI: ledger rows are mapped to invoices deterministically (header synonyms such
  as *Vendor → supplier*, *Net → subtotal*), keeping the sheet name and row number as the source.
- Failures are isolated: a failed page is recorded and the rest continue; the non-critical stages (7, 8) may
  fail without failing the document; an AI configuration or output error leaves the parsed text searchable
  and routes the document to review.
- `reprocess` starts a new run. `resume` reuses parsed pages and the AI checkpoint; `full` starts from
  parsing. Jobs of an older run stop because the document's `current_run_id` changed: queued stages exit
  at once, and a running AI extraction stops before its next Gemini request.

## Extraction flow (stage 5)

1. Pages with text (text layer or OCR) are grouped into chunks: at most 6 pages or 40,000 characters.
2. Each chunk is sent with page markers, the system prompt (`invoice-extraction/v2`, see
   `AI_PROMPTS.md`) and a JSON response schema; `temperature` is 0.
3. The response is validated with Zod; one repair request is allowed on failure.
4. The chunk's result is saved to the checkpoint immediately.
5. Invoices that continue across chunks are merged by normalized invoice number; disagreeing values are
   kept as conflicts.
6. Invoices are upserted with field evidence (page + verbatim quote), confidence, missing and uncertain
   fields. A `resume` run skips this stage if any invoice was already corrected or approved; a `full` run
   replaces all invoices of the document, corrected ones included.

## Validation and verification (stages 6–7)

- **Rules** (`src/server/validation/financial.ts`), all in `decimal.js`: required fields, valid number/date/
  currency, future dates, negative and suspicious amounts, subtotal + tax + shipping + other − discount =
  total within `AMOUNT_TOLERANCE`, tax not above subtotal, line items vs subtotal/total.
- **Duplicates**: an exact key (supplier, number, date, currency, total) matching an earlier upload is an
  error; same supplier and number with different details is a warning. Serialized with an advisory lock.
- **Review routing**: any error or warning, any field the model marked uncertain, and any conflict set
  `needs_review`; otherwise `auto_approved`. Ledger rows go to review only on errors.
- **Comparison** (`src/server/verification/compare.ts`): pairs invoices by normalized number (fallback:
  supplier + date + total, always flagged), then compares fields; PDF vs PDF also compares line items.

## Search

```mermaid
flowchart LR
  Q[Query] --> NL[Deterministic NL parser<br/>supplier, amount range, dates, currency]
  NL --> S[Structured SQL filters]
  Q --> K[Full-text: tsvector + trigram]
  Q --> EMBQ[Engine /embed] --> VEC[pgvector HNSW cosine]
  S --> M[Merged results<br/>with page / sheet / cell sources]
  K --> M
  VEC --> M
```

## Security model

- **Authentication**: database sessions (SHA-256 of a random token stored), scrypt passwords,
  `HttpOnly` + `SameSite=Lax` cookie, 12-hour expiry.
- **Authorization**: role check in the route wrapper; viewers are restricted to their own documents in
  every query (`accessFilter`), and other documents return 404.
- **Uploads**: extension allow-list *and* magic-byte check, size limit, server-generated storage names,
  path-traversal check on every file access, files written `0600`; served only through an authenticated
  endpoint with `no-store` caching and a restrictive CSP.
- **Engine**: bound to `127.0.0.1`, optional shared token, refuses any path outside `UPLOAD_DIR`.
- **AI**: key only on the server (header, never URL or logs); free-tier allowlist; document text treated as
  data (prompt rule against embedded instructions); raw model output hidden from viewers.
- **Abuse**: per-user API and upload rate limits, per-IP login limit, idempotency keys on uploads, atomic
  reprocess claims.
- **Audit**: append-only `processing_history`, plus `manual_corrections` for every changed field.

## Scaling notes

The design scales by adding workers and engine instances; nothing holds a whole document in memory. The
measured bottleneck is the Gemini free tier (about one request every 4 seconds per worker process), then CPU
OCR. For production, object storage would replace the local upload directory, OCR would move to its own
queue with GPU workers, and the free-tier guard would be replaced by an explicit, budgeted paid
configuration. See `EVALUATION_REPORT.md` for measured throughput.
