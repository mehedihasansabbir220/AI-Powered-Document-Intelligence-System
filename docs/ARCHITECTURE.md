# DocuMind AI — Architecture

```mermaid
flowchart TD
  U[User] --> WEB[Next.js UI]
  WEB --> API[Next.js Route Handlers]
  API --> PG[(PostgreSQL + pgvector)]
  API --> STORE[Local File Storage]
  API --> Q[Redis + BullMQ]
  Q --> NW[Node Queue Worker]
  NW --> PY[Python FastAPI Document Engine]
  PY --> PDF[PyMuPDF]
  PY --> OCR[PaddleOCR]
  PY --> SHEET[pandas / openpyxl]
  PDF --> TXT[Normalized Content + Evidence]
  OCR --> TXT
  SHEET --> TXT
  TXT --> GEM[Gemini API - free tier only]
  GEM --> JSON[Schema-validated extraction]
  JSON --> RULES[Deterministic validation + reconciliation]
  RULES --> PG
  PG --> SEARCH[Keyword + pgvector search]
  SEARCH --> WEB
```

## Service responsibilities

### Next.js
- UI, authentication, authorization and REST API.
- Upload initiation and metadata.
- BullMQ producer and separate Node worker process.
- Review workflow, corrections and audit trail.

### Python document engine
- File signature/type validation.
- Digital PDF text extraction.
- OCR for scanned PDFs and images.
- XLSX/XLS/CSV parsing.
- Page/sheet-level chunking and source references.
- Normalized document representation.

### Gemini adapter
- Structured invoice extraction from normalized text and selected page images/PDF batches.
- Strict schema response and evidence references.
- Model name configured by environment.
- Free-tier quota errors are surfaced; no paid fallback.

### Validation engine
- Decimal-based arithmetic.
- Required-field checks.
- Duplicate detection.
- PDF/PDF and PDF/spreadsheet reconciliation.
- Manual-review routing.

## Important design rules

- Do not use an LLM for arithmetic or duplicate uniqueness.
- Every extracted field should retain evidence (page/sheet/cell and source snippet where available).
- Missing values must be null; uncertain values must be flagged.
- Idempotency keys prevent duplicate job execution.
- Queue retries must be bounded and exponential.
- Never log API keys or full financial document contents.
