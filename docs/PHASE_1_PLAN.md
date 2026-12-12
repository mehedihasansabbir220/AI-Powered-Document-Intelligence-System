# Phase 1 — Architecture and repository foundation

## Objective

Establish a reproducible local development environment, agree on service boundaries, and verify that the web application, Python document engine, PostgreSQL/pgvector and Redis start successfully.

## Architecture decisions

1. Next.js App Router is the product UI and primary REST API.
2. Python FastAPI is an internal document-processing service for PyMuPDF, PaddleOCR and spreadsheet parsing.
3. Next.js API handlers enqueue jobs through BullMQ/Redis. A separately running Node worker will orchestrate calls to the Python service in Phase 2.
4. PostgreSQL is the system of record. pgvector is enabled for later semantic retrieval.
5. Gemini is the only cloud AI provider. Use an AI Studio key and a model confirmed as free-tier eligible for the account.
6. Gemini quota exhaustion is a hard failure/review state. Never silently switch to a paid tier.
7. Uploaded files remain in local storage for the assignment; production object storage can be added later.

## Important Gemini free-tier policy

The Gemini free tier has model-specific quotas and availability. Google says free-tier content may be used to improve its products. Therefore:
- Do not enable billing or upgrade the project.
- Verify the selected model in the current pricing page and AI Studio.
- Do not send confidential or real customer financial documents.
- Use synthetic or anonymized test documents.
- Handle 429/quota errors with backoff and a visible `rate_limited` state; do not retry aggressively.

## Day 1 tasks

### A. Repository
- [x] Create monorepo layout.
- [x] Add Next.js app scaffold.
- [x] Add FastAPI document-engine scaffold.
- [x] Add environment template and ignore rules.
- [ ] Install dependencies and lock them.
- [ ] Add CI workflow and formatting/lint rules.

### B. Infrastructure
- [x] PostgreSQL pgvector container.
- [x] Redis container.
- [ ] Verify containers and health checks locally.
- [ ] Add database migration tooling and initial relational schema.

### C. Application checks
- [x] Next.js home page.
- [x] Next.js `/api/health`.
- [x] Python `/health`.
- [ ] Add automated smoke tests.
- [ ] Add structured logging and request IDs.

## Acceptance criteria

- `docker compose up -d postgres redis` succeeds.
- `curl http://localhost:3000/api/health` returns `status=ok`.
- `curl http://localhost:8000/health` returns `status=ok`.
- PostgreSQL reports the `vector` extension installed.
- Redis responds to `PING`.
- `.env` and uploaded files are excluded from Git.
- No paid AI provider or billing-dependent fallback exists.

## Five-day delivery plan

- Day 1: Architecture, repository, local infrastructure, health checks.
- Day 2: Uploads, file validation, PDF/image/spreadsheet parsing, queue.
- Day 3: Gemini extraction, schemas, financial validation, duplicate detection and reconciliation.
- Day 4: Dashboard, review/corrections, keyword and semantic search.
- Day 5: Tests, labeled evaluation, measured report, security review and walkthrough.

## Scope safeguards

A 1,000-page PDF must be processed in bounded page batches. Do not send every page as one unbounded request. Preserve page references, checkpoint each batch, and retry failed batches independently. Gemini PDF support is useful for visual/layout interpretation, but PaddleOCR and local parsers remain the deterministic ingestion path.
