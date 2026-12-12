# DocuMind AI

AI-powered document intelligence for financial documents. DocuMind ingests PDFs (digital and scanned), images and spreadsheets, extracts invoice data with Google Gemini (**free tier only**), validates the arithmetic deterministically, detects duplicates, reconciles documents against each other (PDF vs PDF, PDF vs Excel) and makes everything searchable by keyword and meaning.

## Features

- **Multi-format ingestion**: PDF (digital and scanned), JPG/JPEG, PNG, TIFF (incl. multi-page), XLSX, XLS, CSV. File types are verified by their content (magic bytes), not their extension.
- **Large documents**: page-level processing in configurable batches with bounded concurrency, per-batch retries, checkpoints and failure isolation (one bad page does not fail a 1,000-page PDF).
- **Text extraction**: PyMuPDF text layer + coordinates, pdfplumber tables; PaddleOCR for scanned pages and images with adaptive preprocessing (deskew, denoise and contrast only when measured necessary).
- **Spreadsheets**: multiple sheets, header detection, original values preserved alongside normalized numbers/dates, cell references (e.g. `Ledger!F4`). Ambiguous dates such as `03/04/2026` are never guessed.
- **AI extraction**: Gemini structured JSON output, validated against a strict schema; missing values stay `null`, uncertain fields and conflicts are flagged, with field-level confidence and source evidence (page + snippet).
- **Financial validation**: `Decimal` arithmetic (never floats, never the AI's arithmetic): required fields, subtotal + tax = total (with discount/shipping/other charges when present), line items, negative/invalid amounts, currency, configurable tolerance.
- **Duplicate detection**: exact duplicates on normalized supplier + invoice number + date + currency + total; similar invoices are flagged as *possible* duplicates for review, never auto-rejected.
- **Cross-document verification**: PDF vs PDF and PDF vs Excel/CSV, matched on normalized invoice numbers, with field-level discrepancy reports and source references. Runs automatically when documents share invoice numbers, or on demand.
- **Search**: PostgreSQL full-text search + semantic search (pgvector + a local open-source embedding model), with natural-language filters, e.g. *"invoices from ABC Technologies above 5000 dollars"*.
- **Review workflow**: side-by-side original document and extracted fields, editable fields and line items, re-validation on save, approval/rejection, full correction history and audit log.
- **Background processing**: Redis + BullMQ, 10 independent stages, retries with exponential backoff, timeouts, dead-letter queue, idempotent jobs and live progress.
- **Security**: session auth, role-based access (admin / reviewer / viewer), private file storage, path-traversal protection, size limits, rate limiting, parameterized SQL, audit logging, no secrets in logs or the browser.

## Architecture

```mermaid
flowchart LR
  UI[Next.js dashboard] --> API[Next.js Route Handlers<br/>auth, Zod validation, RBAC]
  API --> PG[(PostgreSQL + pgvector)]
  API --> FS[Private local storage]
  API --> Q[Redis / BullMQ]
  Q --> W[Node worker<br/>10-stage pipeline]
  W --> ENG[Python FastAPI engine<br/>PyMuPDF, pdfplumber, PaddleOCR,<br/>pandas/openpyxl, fastembed]
  W --> GEM[Gemini API<br/>free tier only]
  W --> PG
```

Pipeline stages: `DOCUMENT_UPLOAD → DOCUMENT_VALIDATION → DOCUMENT_PARSING → OCR_PROCESSING → AI_EXTRACTION → FINANCIAL_VALIDATION → CROSS_DOCUMENT_VERIFICATION → EMBEDDING_GENERATION → INDEXING → COMPLETION`

More detail: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

| Layer | Technology |
|---|---|
| Frontend | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS 4 |
| Backend API | Next.js Route Handlers, Zod |
| Worker | Node.js + BullMQ (separate process) |
| Document engine | Python 3.12, FastAPI, PyMuPDF, pdfplumber, PaddleOCR 3.x, pandas, openpyxl, xlrd, Pillow |
| AI | Google Gemini API via Google AI Studio (free tier only, REST) |
| Embeddings | `BAAI/bge-small-en-v1.5` via fastembed (local, ONNX, CPU, 384 dims) |
| Database | PostgreSQL 16 + pgvector |
| Queue | Redis 7 + BullMQ |
| Infrastructure | Docker Compose (Postgres, Redis) |

## Zero-paid-AI policy

- The only cloud AI provider is the **Gemini API free tier**. There is no fallback to any other provider.
- The app **refuses** to call Gemini unless `GEMINI_FREE_TIER_ONLY=true` **and** `GEMINI_MODEL` is on the `GEMINI_FREE_TIER_MODELS` allowlist.
- When the free quota is exhausted (HTTP 429), the document is paused with status **rate limited**, its progress is saved, and nothing is retried aggressively. Click **Resume / retry** after the quota resets (daily quotas reset at midnight Pacific time).
- Embeddings and OCR run locally; no paid embedding or OCR service is used.
- Do not enable billing on your Google AI Studio project.
- **Use synthetic or anonymized documents only**: Google may use free-tier content to improve its products.
- Free-tier models and quotas change. Check https://ai.google.dev/gemini-api/docs/pricing before choosing `GEMINI_MODEL`.

## Prerequisites

- **Node.js 20.9+** and **pnpm 9** (`corepack enable`)
- **Python 3.12** (tested; e.g. `brew install python@3.12`). Python 3.13/3.14 are not supported by all pinned packages.
- **Docker** (Docker Desktop or OrbStack) — make sure it is running before `docker compose up`
- A **Google AI Studio API key** (free tier) — optional: without it, everything except AI invoice extraction still works

Tested on macOS (Apple M2, 16 GB).

## Setup

### 1. Configure the environment

```bash
cp .env.example .env
```

Then edit `.env`:

- `GEMINI_API_KEY` — your Google AI Studio key
- `GEMINI_MODEL` — a free-tier model from the allowlist (default `gemini-3.5-flash-lite`)
- `SEED_ADMIN_EMAIL` / `SEED_ADMIN_PASSWORD` (and optionally reviewer/viewer users) — min 8 characters, 12+ recommended

All services (web, worker, engine) read this single repository-root `.env`.

### 2. Start PostgreSQL and Redis

```bash
docker compose up -d postgres redis
```

PostgreSQL is published on host port **5434** (not 5432) so it does not clash with a locally installed Postgres. Change `POSTGRES_HOST_PORT` and `DATABASE_URL` together if you need a different port.

### 3. Install dependencies

```bash
corepack enable
pnpm install

python3.12 -m venv services/document-engine/.venv
services/document-engine/.venv/bin/pip install -r services/document-engine/requirements.txt
```

### 4. Create the database schema and users

```bash
pnpm db:migrate
pnpm db:seed
```

### 5. Run the three processes (three terminals)

```bash
pnpm dev:document-engine   # Python engine  -> http://127.0.0.1:8000
pnpm dev:worker            # background pipeline worker
pnpm dev:web               # web app + API  -> http://localhost:3000
```

`pnpm dev:document-engine` uses the virtualenv directly, so you do not need to activate it.

Open http://localhost:3000 and sign in with the seeded admin user.

> **First run:** PaddleOCR (~16 MB) and the embedding model (~130 MB) are downloaded automatically on first use and cached locally.

## Usage

1. **Upload** — drag and drop files on the Upload page; progress is shown per file and per processing stage.
2. **Documents** — open a document to see stage-by-stage status, extracted text, the original file, extracted invoices and the audit history.
3. **Review** — open an invoice to compare it with the source, check confidence and evidence, fix fields or line items, and approve or reject. Every change is re-validated and recorded.
4. **Validation errors** — all open rule violations across documents, grouped by rule.
5. **Comparison** — pick two documents (PDF vs PDF or PDF vs spreadsheet) to get a field-level discrepancy report.
6. **Search** — keyword, semantic or hybrid search with natural-language filters; every result links back to its source page or spreadsheet row.
7. **Processing jobs** — queue health, retries, failures and dead-lettered jobs.
8. **Settings** — read-only configuration status, including the free-tier guard.

### Roles

| Role | Can |
|---|---|
| `admin` | everything |
| `reviewer` | view all documents, upload, correct/approve invoices, compare, reprocess |
| `viewer` | view and search **only their own** documents (read-only) |

## API

All endpoints require a session cookie (`POST /api/auth/login`) unless noted.

| Method | Endpoint | Description |
|---|---|---|
| POST | `/api/auth/login` | Sign in (public, rate limited) |
| POST | `/api/auth/logout` | Sign out |
| POST | `/api/documents/upload` | Multipart upload (`files`), returns `202` and enqueues processing. Supports `Idempotency-Key` |
| GET | `/api/documents` | List with pagination and filters (`page`, `page_size`, `status`, `kind`, `q`) |
| GET | `/api/documents/:id` | Document details, page statistics, sheets, audit history |
| GET | `/api/documents/:id/status` | Live status and per-stage progress |
| GET | `/api/documents/:id/results` | Extracted invoices, line items, validation errors, comparisons |
| GET | `/api/documents/:id/pages` | Extracted page text or sheet rows |
| GET | `/api/documents/:id/file` | Original file (authorized, private, never public) |
| POST | `/api/documents/:id/reprocess` | `{"mode": "resume" \| "full"}` |
| GET | `/api/invoices/:id` | Invoice with evidence, confidence, errors, corrections |
| PATCH | `/api/invoices/:id` | Manual correction / approve / reject (re-validates) |
| GET | `/api/validation-errors` | Validation issues with filters |
| POST | `/api/validation-errors/:id/resolve` | Resolve an issue with a reason |
| POST | `/api/verification/compare` | Compare two documents |
| GET | `/api/verification/comparisons[/:id]` | Comparison history / discrepancy report |
| GET | `/api/search` | Keyword / semantic / hybrid search (`q`, `mode`, filters) |
| GET | `/api/processing/jobs[/:id]` | Processing jobs and queue counts |
| GET | `/api/dashboard` | Live dashboard figures |
| GET | `/api/settings` | Non-secret configuration status |
| GET | `/api/health` | Database and Redis health (public) |

Errors use one shape: `{"error": {"code", "message", "details?"}}`. Every response carries an `x-request-id` header.

## Testing

```bash
pnpm test:web          # TypeScript unit tests (validation, duplicates, comparison, NL query, Gemini provider)
pnpm test:engine       # Python engine tests incl. real PaddleOCR (PDF, scans, PNG/JPG/TIFF, XLSX, CSV)
pnpm test:integration  # API + pipeline tests against a separate `documind_test` database (needs Postgres + Redis running)
pnpm test              # unit + engine
```

The Gemini provider is tested with a mocked HTTP layer (quota exhaustion, rate limits, timeouts, malformed output), so tests never use your quota.

## Configuration reference

See [`.env.example`](.env.example) for every variable. Key ones:

| Variable | Default | Purpose |
|---|---|---|
| `PAGE_BATCH_SIZE` | 25 | Pages per parsing batch |
| `PAGE_BATCH_CONCURRENCY` | 2 | Parallel parsing batches per document |
| `OCR_BATCH_SIZE` | 4 | Pages per OCR request |
| `WORKER_CONCURRENCY` | 2 | Parallel pipeline jobs |
| `GEMINI_MAX_PAGES_PER_REQUEST` | 6 | Pages per Gemini request |
| `GEMINI_MIN_INTERVAL_MS` | 4000 | Minimum gap between Gemini requests (protects the free RPM quota) |
| `AMOUNT_TOLERANCE` | 0.02 | Rounding tolerance for amount checks |
| `MAX_UPLOAD_MB` | 100 | Maximum size per file |

## Repository layout

```text
apps/web/
  src/app/              Pages (dashboard UI) and REST API route handlers
  src/server/           Business logic: ai/, pipeline/, validation/, verification/, search/, auth/
  src/worker/           BullMQ worker process
  scripts/              migrate, seed
  tests/                unit tests; tests/integration/ API + pipeline tests
services/document-engine/
  app/                  FastAPI app and processors (pdf, ocr, spreadsheet, signatures)
  tests/                pytest suite with synthetic fixture generators
infra/migrations/       SQL migrations
docs/                   Architecture and plans
docker-compose.yml      PostgreSQL (pgvector) + Redis
```

## Troubleshooting

| Problem | Fix |
|---|---|
| `failed to connect to the docker API ... docker.sock` | Docker isn't running. Start Docker Desktop / OrbStack (`orb start`). |
| `role "documind" does not exist` | You are hitting a local Postgres on 5432. Use the Docker port from `.env` (`5434`). |
| `No matching distribution found for paddlepaddle` | Your venv uses Python 3.13/3.14. Recreate it with Python 3.12. |
| `Invalid environment configuration: ...` | A required variable is missing in the root `.env`; compare with `.env.example`. |
| Document stuck in **queued** | The worker isn't running: `pnpm dev:worker`. |
| Document **rate limited** | Gemini free quota exhausted. Wait for the reset, then **Resume / retry**. |
| Semantic search unavailable | The document engine isn't running: `pnpm dev:document-engine`. |

## Documentation

| Document | Contents |
|---|---|
| [Architecture](docs/ARCHITECTURE.md) | Components, the 10-stage pipeline, extraction flow, security model |
| [Database schema](docs/DATABASE_SCHEMA.md) | ER diagram, every table, integrity rules, indexes |
| [API specification](docs/API_SPEC.md) | Every endpoint, request/response shapes, errors, roles |
| [Technical decisions](docs/TECHNICAL_DECISIONS.md) | What was chosen, why, and what it costs |
| [AI prompts](docs/AI_PROMPTS.md) | The extraction prompt, schema, version history |
| [Evaluation report](docs/EVALUATION_REPORT.md) | Measured accuracy, OCR error, throughput, limitations |
| [Implementation plan](docs/IMPLEMENTATION_PLAN.md) | Phases, status and how each item was verified |
| [Demo walkthrough](docs/DEMO_WALKTHROUGH.md) | A 12-minute demo script with synthetic documents |
| [AI-assisted development](docs/AI_ASSISTED_DEVELOPMENT.md) | How AI tools were used to build this |

## Evaluation

Measured on labeled synthetic data through the real pipeline (`pnpm eval`); full results and limitations in
the [evaluation report](docs/EVALUATION_REPORT.md). Held-out dataset, 29 documents / 38 invoices
(digital, scanned and photographed invoices, multi-invoice PDFs, an XLSX ledger), `gemini-3.5-flash-lite` free tier:

| Metric | Result |
|---|---|
| Field-level accuracy | 99.7% |
| Invoices with every field correct | 97.4% |
| Invented values (fields that must stay empty) | 0 of 91 |
| Planted validation problems caught (recall) | 100% |
| Ledger reconciliation verdicts | 6 / 6 |
| OCR character error rate | 0.06% |
| 1,000-page PDF | Parsed in 23 s, 50 scanned pages OCR'd in 5 min; AI extraction not measured (run skipped) |

## Project status

Implemented and verified by passing automated tests or measured runs:

- Document engine: file-signature validation, digital PDF extraction with text normalization, OCR (scanned PDF, PNG, JPG, TIFF, multi-frame TIFF, low-contrast scans), XLSX, XLS and CSV parsing — 20 pytest tests (8 with real OCR)
- Financial validation, duplicate keys, cross-document comparison, natural-language query parsing, Gemini provider (free-tier guard, quota and rate-limit handling, timeouts, malformed output) — 29 unit tests
- API and pipeline against a real database and Redis: auth/RBAC, uploads, access isolation (including comparisons), corrections, comparison, search, Gemini quota exhaustion and resume, retries/dead-letter, idempotency, order-independent duplicate detection, cancellation of superseded runs — 25 integration tests
- Web app: production build passes
- Measured evaluation (above); for the 1,000-page PDF only parsing and OCR were measured

Partial / not done:

- No browser-level UI tests; the UI was exercised manually.
- No CI pipeline; tests run locally.
- Currency symbols on scanned pages (`€`, `£`) are sometimes not read by OCR; the currency is then left empty and the invoice goes to review (see the evaluation report).
- A `full` reprocess replaces a document's invoices, including manually corrected ones; use `resume` to keep reviewed work.
- Search relevance has not been measured (no labeled queries).
- Extraction accuracy on a 1,000-page document has not been measured (the run was skipped after parsing and OCR).

## Security notes

Never commit `.env`, API keys, uploaded documents or real financial data. Uploaded files live in the private `UPLOAD_DIR` (outside the web root) and are only served to authorized users through the API.
