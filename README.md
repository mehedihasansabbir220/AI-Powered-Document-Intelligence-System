# DocuMind AI

**AI-powered document intelligence for finance teams.** DocuMind reads invoices from PDFs, scans, photos and
spreadsheets, extracts structured data with an LLM, verifies every number with deterministic rules,
reconciles documents against each other and against the accounts-payable ledger, and makes everything
searchable — through a REST API and a web interface.

![Next.js](https://img.shields.io/badge/Next.js_15-000?logo=nextdotjs&logoColor=fff)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=fff)
![Python](https://img.shields.io/badge/Python_3.12-3776AB?logo=python&logoColor=fff)
![FastAPI](https://img.shields.io/badge/FastAPI-009688?logo=fastapi&logoColor=fff)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL_+_pgvector-4169E1?logo=postgresql&logoColor=fff)
![Redis](https://img.shields.io/badge/Redis_+_BullMQ-DC382D?logo=redis&logoColor=fff)
![Gemini](https://img.shields.io/badge/Gemini-free_tier-8E75B2?logo=googlegemini&logoColor=fff)
![Tests](https://img.shields.io/badge/tests-75_passing-2ea44f)

---

## The problem

A company receives thousands of financial documents a day — invoices, receipts, scanned PDFs of up to
~1,000 pages, images, Excel and CSV exports. People retype invoice details, re-check the arithmetic, and
cross-check PDFs against other PDFs and against spreadsheets. It is slow, and errors slip through.

## What DocuMind does

| | |
|---|---|
| **Ingests anything** | PDF (digital and scanned), JPG, PNG, TIFF (multi-page), XLSX, XLS, CSV — verified by file content, not extension. Corrupted and password-protected files are rejected with a clear reason. |
| **Reads it** | PDF text layers with layout and tables; local OCR (PaddleOCR) for scans and photos with adaptive deskew/denoise; spreadsheets with header detection and cell references. |
| **Understands it** | Gemini extracts invoice number, date, supplier, customer, subtotal, tax, total, currency and line items as schema-validated JSON — with the page and quote each value came from. Missing or ambiguous values stay empty; nothing is invented. |
| **Checks it** | Exact decimal arithmetic (never the model's): totals, tax, line items, discounts, shipping; missing and invalid fields; exact and possible duplicates. Anything doubtful goes to a review queue. |
| **Reconciles it** | PDF ↔ PDF and PDF ↔ Excel/CSV, automatically for documents that share invoice numbers or on demand, with field-level discrepancies traced to the page and the spreadsheet cell. |
| **Finds it** | Keyword search, natural-language filters (*"invoices from Fabrikam above 5000 euros in March"*) and semantic search with a local embedding model. |
| **Lets people fix it** | A review screen beside the original document: correct fields and line items, re-validated instantly, with a full audit trail. |

## Results

Measured end to end through the real pipeline on a labeled synthetic dataset the extraction prompt was
**not** tuned on (29 documents, 38 invoices: digital, scanned and photographed invoices, multi-invoice
PDFs, an Excel ledger, and deliberately planted errors). Model: `gemini-3.5-flash-lite`, free tier.

| Metric | Result |
|---|---|
| Field-level extraction accuracy | **99.7%** |
| Invoices with every field correct | **97.4%** |
| Values invented where the document is silent or ambiguous | **0 of 91** |
| Planted problems caught (wrong totals, missing fields, ambiguous dates, duplicates) | **100%** |
| PDF ↔ ledger reconciliation verdicts correct | **6 / 6** |
| Document success rate / failure rate | **100% / 0%** |
| OCR character error rate (scans and photos) | **0.06%** |
| Upload API response (median) | **29 ms** |
| 1,000-page PDF: parsing / OCR of 50 scanned pages | **23 s / 5 min** |

How these were measured, the full per-field tables, what went wrong along the way and the limitations:
**[Evaluation report](docs/EVALUATION_REPORT.md)**. Test suite: **[75 automated tests, all passing](docs/TEST_RESULTS.md)**.

## Architecture

```mermaid
flowchart LR
  UI[Next.js web app] --> API[REST API<br/>auth · RBAC · rate limits · Zod]
  API --> PG[(PostgreSQL<br/>+ pgvector)]
  API --> FS[(Private file storage)]
  API -- enqueue --> Q[(Redis / BullMQ)]
  Q --> W[Pipeline worker<br/>10 stages, checkpoints, retries]
  W --> ENG[Document engine · FastAPI<br/>PyMuPDF · pdfplumber · PaddleOCR<br/>pandas · openpyxl · embeddings]
  W --> LLM[Gemini API<br/>free tier, guarded]
  W --> PG
```

Every upload runs through ten independently retried, checkpointed stages:

`UPLOAD → VALIDATION → PARSING → OCR → AI EXTRACTION → FINANCIAL VALIDATION → CROSS-DOCUMENT VERIFICATION → EMBEDDINGS → INDEXING → COMPLETION`

Details: [architecture](docs/ARCHITECTURE.md) · [database schema](docs/DATABASE_SCHEMA.md) · [API](docs/API_SPEC.md)

## Engineering highlights

- **The LLM reads; code decides.** The model only turns text into fields. Arithmetic, duplicates,
  reconciliation and search filters are deterministic, so a model mistake is caught rather than trusted —
  in evaluation, the total-mismatch rule caught every case where the model double-counted a line item.
- **No guessing.** `03/04/2026` (March or April?) and a bare `$` (USD, CAD, AUD?) are left empty and routed to
  review; every extracted value carries its source quote, page and confidence.
- **Built for 1,000-page documents.** Pages are parsed in bounded batches, failures are isolated per page,
  and AI extraction checkpoints every request, so an interruption resumes instead of starting over.
- **Reliable background processing.** One job per stage with deterministic IDs (idempotent re-delivery),
  exponential backoff, a dead-letter queue, stage timeouts, and runs that stop immediately when superseded.
- **Zero paid AI, enforced in code.** The provider refuses to start unless the model is on a free-tier
  allow-list; daily-quota exhaustion pauses the document (resumable) instead of retrying; OCR and embeddings
  run locally.
- **Money is never a float.** `numeric(18,4)` in Postgres, strings over the wire, `decimal.js` in code.
- **Security by default.** Database-backed sessions (hashed tokens, scrypt passwords), role-based access with
  per-owner isolation, magic-byte upload checks, path-traversal guards, private file serving, rate limits,
  parameterized SQL, an append-only audit log, and no secrets in logs or the browser.
- **Measured, not claimed.** A reproducible labeled dataset generator and a scoring harness produce the
  evaluation numbers directly from real runs.

More: [technical decisions and trade-offs](docs/TECHNICAL_DECISIONS.md) · [AI prompts](docs/AI_PROMPTS.md)

## Tech stack

| Layer | Technology |
|---|---|
| Frontend | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS 4 |
| API | Next.js Route Handlers, Zod |
| Worker | Node.js, BullMQ (separate process) |
| Document engine | Python 3.12, FastAPI, PyMuPDF, pdfplumber, PaddleOCR 3 (PP-OCRv5), pandas, openpyxl, xlrd, Pillow |
| AI | Google Gemini API (free tier, REST, structured output) |
| Embeddings | `BAAI/bge-small-en-v1.5` via fastembed (local, CPU) |
| Data | PostgreSQL 16 + pgvector, Redis 7 |
| Infrastructure | Docker Compose |

## Getting started

### Prerequisites

- Node.js 20.9+ and pnpm 9 (`corepack enable`)
- Python 3.12 (3.13+ is not supported by all pinned packages)
- Docker (Docker Desktop or OrbStack), running
- A Google AI Studio API key (free tier) — optional; without it everything except AI extraction works

### 1. Configure

```bash
cp .env.example .env
```

Set `GEMINI_API_KEY`, keep `GEMINI_MODEL` on a free-tier model from the allow-list, and choose the seed
users' passwords (`SEED_ADMIN_PASSWORD` etc., 12+ characters recommended). One root `.env` serves every process.

### 2. Start PostgreSQL and Redis

```bash
docker compose up -d postgres redis
```

Postgres is published on host port **5434** so it does not collide with a local Postgres on 5432.

### 3. Install

```bash
pnpm install
python3.12 -m venv services/document-engine/.venv
services/document-engine/.venv/bin/pip install -r services/document-engine/requirements.txt
```

### 4. Create the schema and users

```bash
pnpm db:migrate
pnpm db:seed
```

### 5. Run (three terminals)

```bash
pnpm dev:document-engine   # document engine  → http://127.0.0.1:8000
pnpm dev:worker            # pipeline worker
pnpm dev:web               # web app + API    → http://localhost:3000
```

Sign in with a seeded user. On first use the OCR and embedding models are downloaded and cached.

### Try it

`pnpm eval:generate` creates a synthetic dataset in `eval/dataset/` (invoices with planted errors, scans,
photos and a ledger). Upload it and follow the [demo walkthrough](docs/DEMO_WALKTHROUGH.md).

## Using the app

| Page | What you do there |
|---|---|
| Dashboard | Live totals, documents by status, open validation issues |
| Upload | Drag in many files; watch each one move through the stages |
| Documents | Status per stage, extracted text, the original file, invoices, audit history; resume or reprocess |
| Invoice review | Fields next to the source with evidence and confidence; correct, approve or reject |
| Validation | Every open issue across documents, by rule |
| Compare | PDF ↔ PDF or PDF ↔ spreadsheet discrepancy reports |
| Search | Keyword, natural-language and semantic search with links to the source page or row |
| Jobs | Queue health, retries, failures and dead-lettered jobs |
| Settings | Effective configuration, including the free-tier guard |

Roles: **admin** (everything), **reviewer** (all documents, upload, correct, compare, reprocess),
**viewer** (read-only, own documents only).

## API

REST, JSON, session cookie authentication. Main endpoints:

| Method | Endpoint | Purpose |
|---|---|---|
| `POST` | `/api/documents/upload` | Upload one or many files (`202`, processing in background; idempotency keys) |
| `GET` | `/api/documents/:id/status` | Live status and per-stage progress |
| `GET` | `/api/documents/:id/results` | Extracted invoices, line items, validation errors, comparisons |
| `POST` | `/api/documents/:id/reprocess` | Resume or fully reprocess a failed or paused document |
| `PATCH` | `/api/invoices/:id` | Manual correction, approval or rejection (re-validated, audited) |
| `GET` | `/api/validation-errors` | Review queue with filters |
| `POST` | `/api/verification/compare` | Compare two documents |
| `GET` | `/api/search` | Keyword, semantic or hybrid search with natural-language filters |
| `GET` | `/api/processing/jobs` | Processing jobs and queue counts |

Full reference with request/response shapes and error codes: [API specification](docs/API_SPEC.md).

## Testing and evaluation

```bash
pnpm test:web          # TypeScript unit tests
pnpm test:integration  # API + pipeline against real Postgres and Redis (separate test database)
pnpm test:engine       # document engine, including real OCR
pnpm eval              # end-to-end evaluation on labeled data (uses ~28 free-tier Gemini requests)
```

Tests never call Gemini (mocked provider). Results: [test results](docs/TEST_RESULTS.md) ·
[evaluation report](docs/EVALUATION_REPORT.md).

## Free-tier AI policy

- Gemini free tier is the only cloud AI; there is no fallback to any other provider.
- The app refuses to run extraction unless `GEMINI_FREE_TIER_ONLY=true` and the model is allow-listed.
- When the daily quota runs out, the document is paused as **rate limited** with its progress saved; resume it
  after the quota resets.
- Use synthetic or anonymized documents only: free-tier content may be used by the provider to improve its
  products. Do not enable billing.

## Project structure

```text
apps/web/                  Next.js app: pages, REST API, pipeline worker
  src/server/              ai/, pipeline/, validation/, verification/, search/, auth/
  src/worker/              BullMQ worker process
  scripts/                 migrate, seed, eval
  tests/                   unit tests; tests/integration/ API + pipeline
services/document-engine/  FastAPI engine: PDF, OCR, spreadsheet, embeddings (+ pytest suite)
infra/migrations/          SQL schema
eval/                      dataset generator and recorded evaluation results
docs/                      architecture, schema, API, decisions, prompts, evaluation, tests, demo
```

## Limitations and next steps

- Evaluated on synthetic invoices (English, three currencies). Real-world layouts — logos, stamps,
  handwriting, much worse scans — need a larger labeled set.
- Currency symbols on scanned pages (`€`, `£`) are sometimes missed by the English OCR model; the currency is
  then left empty and routed to review. Next: try the multilingual recognition model.
- AI extraction on a full 1,000-page document was not measured end to end; it is bounded by the free tier
  (about 20 minutes per 1,000 pages at the observed rate).
- A **full** reprocess replaces manually corrected invoices (use **resume** to keep reviewed work).
- No browser-level UI tests or CI pipeline yet; search relevance has not been measured.
- For production: object storage instead of local files, OCR on dedicated (GPU) workers, and an explicitly
  budgeted paid model tier for real documents.

## Documentation

| | |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Components, pipeline, extraction flow, security model |
| [Database schema](docs/DATABASE_SCHEMA.md) | ER diagram, tables, integrity rules, indexes |
| [API specification](docs/API_SPEC.md) | Endpoints, payloads, errors, roles |
| [Technical decisions](docs/TECHNICAL_DECISIONS.md) | Choices, reasons and trade-offs |
| [AI prompts](docs/AI_PROMPTS.md) | Extraction prompt, schema, version history |
| [Evaluation report](docs/EVALUATION_REPORT.md) | Measured metrics and limitations |
| [Test results](docs/TEST_RESULTS.md) | All 75 tests and what they cover |
| [Implementation plan](docs/IMPLEMENTATION_PLAN.md) | Phases and verification status |
| [Demo walkthrough](docs/DEMO_WALKTHROUGH.md) | Script for a 12-minute demo |
| [AI-assisted development](docs/AI_ASSISTED_DEVELOPMENT.md) | Disclosure |

## Troubleshooting

| Problem | Fix |
|---|---|
| `failed to connect to the docker API` | Start Docker Desktop / OrbStack. |
| `role "documind" does not exist` | You are reaching a local Postgres on 5432; use port 5434 from `.env`. |
| `No matching distribution found for paddlepaddle` | Recreate the virtualenv with Python 3.12. |
| `Invalid environment configuration` | A variable is missing in the root `.env`; compare with `.env.example`. |
| Document stuck in **queued** | Start the worker: `pnpm dev:worker`. |
| Document **rate limited** | Free-tier quota exhausted; resume after it resets. |
| Semantic search unavailable | Start the document engine: `pnpm dev:document-engine`. |

---

Never commit `.env`, API keys, uploaded documents or real financial data.
