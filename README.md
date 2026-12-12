# DocuMind AI

AI-powered document intelligence and financial verification. Phase 1 repository scaffold.

## Fixed architecture

- Web application and API: Next.js App Router + TypeScript
- AI: Google Gemini Developer API, **free tier only**
- OCR: PaddleOCR (Python)
- PDF processing: PyMuPDF
- Spreadsheet processing: pandas + openpyxl
- Database: PostgreSQL + pgvector
- Queue: Redis + BullMQ
- Processing service: Python + FastAPI
- Local development: Docker Compose

## Zero-paid-AI guardrails

1. Create a Gemini API key in Google AI Studio and use only a model explicitly available on the free tier for your account.
2. Do not enable billing or upgrade the Google AI project to a paid tier.
3. Set `GEMINI_FREE_TIER_ONLY=true`. The application must fail closed when the free quota is exhausted; it must never switch to a paid endpoint or model.
4. Free-tier quotas and model availability can change. Check the current official pricing page before choosing `GEMINI_MODEL`.
5. Google states that free-tier content may be used to improve its products. Use synthetic/anonymized invoices only; do not upload confidential financial documents or personal data.
6. PostgreSQL, Redis, local storage, OCR and embeddings can run locally without paid services.

Official references:
- https://ai.google.dev/gemini-api/docs/pricing
- https://ai.google.dev/gemini-api/docs/get-started
- https://ai.google.dev/gemini-api/docs/document-processing

## Prerequisites

- Node.js 20.9+
- pnpm 9+
- Python 3.11+
- Docker Desktop / Docker Engine
- Google AI Studio API key (free-tier access)

## Repository layout

```text
apps/
  web/                 Next.js UI and API
services/
  document-engine/     FastAPI OCR/document processing service
packages/
  shared/              Shared TypeScript contracts
infra/
  postgres/             PostgreSQL initialization
docs/                   Architecture and phase plan
```

## Start infrastructure

```bash
cp .env.example .env
docker compose up -d postgres redis
```

## Install dependencies

```bash
corepack enable
pnpm install
python3 -m venv services/document-engine/.venv
source services/document-engine/.venv/bin/activate
pip install -r services/document-engine/requirements.txt
```

On Windows PowerShell, activate with:
`services\document-engine\.venv\Scripts\Activate.ps1`

## Run the applications

```bash
pnpm dev:web
```

In another terminal:

```bash
source services/document-engine/.venv/bin/activate
pnpm dev:document-engine
```

The scaffold includes placeholders and health endpoints only. It is not yet the completed assignment. Phase 2 will implement uploads, queue orchestration, file validation, and persistent job status.

## Environment variables

See `.env.example`. Never commit `.env`, API keys, uploaded documents, or real financial data.

## Quality gates for Phase 1

- [ ] PostgreSQL starts and `vector` extension is available.
- [ ] Redis starts and accepts connections.
- [ ] Next.js health route returns HTTP 200.
- [ ] FastAPI health route returns HTTP 200.
- [ ] Environment validation rejects missing required settings.
- [ ] No secrets are committed.
# AI-Powered-Document-Intelligence-System
