-- DocuMind AI initial schema
-- Applied by apps/web/scripts/migrate.ts (tracked in schema_migrations).

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- Shared trigger to maintain updated_at.
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- users
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email          text NOT NULL,
  display_name   text NOT NULL,
  password_hash  text NOT NULL,
  role           text NOT NULL DEFAULT 'viewer' CHECK (role IN ('admin', 'reviewer', 'viewer')),
  is_active      boolean NOT NULL DEFAULT true,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_lower_uidx ON users (lower(email));
CREATE TRIGGER users_updated_at BEFORE UPDATE ON users FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- documents
-- ---------------------------------------------------------------------------
CREATE TABLE documents (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id           uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  original_filename  text NOT NULL,
  storage_key        text NOT NULL UNIQUE,
  mime_type          text NOT NULL,
  file_kind          text NOT NULL CHECK (file_kind IN ('pdf', 'image', 'spreadsheet', 'csv')),
  size_bytes         bigint NOT NULL CHECK (size_bytes >= 0),
  sha256             char(64) NOT NULL,
  idempotency_key    text,
  status             text NOT NULL DEFAULT 'uploaded' CHECK (status IN (
                       'uploaded', 'queued', 'processing', 'completed',
                       'needs_review', 'failed', 'rate_limited')),
  current_stage      text,
  page_count         integer,
  pages_completed    integer NOT NULL DEFAULT 0,
  pages_failed       integer NOT NULL DEFAULT 0,
  progress_percent   numeric(5,2) NOT NULL DEFAULT 0,
  error_message      text,
  metadata           jsonb NOT NULL DEFAULT '{}'::jsonb,
  processed_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX documents_owner_created_idx ON documents (owner_id, created_at DESC);
CREATE INDEX documents_status_idx ON documents (status);
CREATE INDEX documents_sha256_idx ON documents (sha256);
CREATE UNIQUE INDEX documents_owner_idempotency_uidx ON documents (owner_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE TRIGGER documents_updated_at BEFORE UPDATE ON documents FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- document_pages: one row per PDF page or image (page 1 for images)
-- ---------------------------------------------------------------------------
CREATE TABLE document_pages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id       uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  page_number       integer NOT NULL CHECK (page_number >= 1),
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN (
                      'pending', 'text_extracted', 'needs_ocr', 'ocr_completed', 'empty', 'failed')),
  extraction_method text CHECK (extraction_method IN ('text_layer', 'ocr')),
  text_content      text,
  char_count        integer NOT NULL DEFAULT 0,
  ocr_confidence    numeric(5,4),
  width             numeric(10,2),
  height            numeric(10,2),
  blocks            jsonb NOT NULL DEFAULT '[]'::jsonb,   -- text blocks with bbox coordinates
  tables            jsonb NOT NULL DEFAULT '[]'::jsonb,   -- pdfplumber tables
  attempts          integer NOT NULL DEFAULT 0,
  error_message     text,
  search_vector     tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(text_content, ''))) STORED,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, page_number)
);
CREATE INDEX document_pages_status_idx ON document_pages (document_id, status);
CREATE INDEX document_pages_search_idx ON document_pages USING gin (search_vector);
CREATE TRIGGER document_pages_updated_at BEFORE UPDATE ON document_pages FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- document_sheets: one row per spreadsheet sheet (CSV = single sheet)
-- ---------------------------------------------------------------------------
CREATE TABLE document_sheets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id     uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  sheet_index     integer NOT NULL CHECK (sheet_index >= 0),
  sheet_name      text NOT NULL,
  header_row      integer,                 -- 1-based spreadsheet row number of detected header
  columns         jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{index, letter, header, inferred_type}]
  row_count       integer NOT NULL DEFAULT 0,
  rows            jsonb NOT NULL DEFAULT '[]'::jsonb,  -- [{row_number, cells:{header:{raw, normalized, ref}}}]
  text_content    text,
  search_vector   tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(text_content, ''))) STORED,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, sheet_index)
);
CREATE INDEX document_sheets_search_idx ON document_sheets USING gin (search_vector);
CREATE TRIGGER document_sheets_updated_at BEFORE UPDATE ON document_sheets FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- invoices: extracted from documents (source_kind='document') or
-- mapped from spreadsheet rows (source_kind='ledger_row')
-- ---------------------------------------------------------------------------
CREATE TABLE invoices (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id            uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  source_kind            text NOT NULL CHECK (source_kind IN ('document', 'ledger_row')),
  source_index           integer NOT NULL DEFAULT 0,   -- ordinal within the document (idempotent upsert key)
  source_pages           integer[] NOT NULL DEFAULT '{}',
  source_sheet           text,
  source_row             integer,
  invoice_number         text,
  invoice_number_normalized text,
  invoice_date           date,
  supplier_name          text,
  supplier_normalized    text,
  customer_name          text,
  subtotal               numeric(18,4),
  tax                    numeric(18,4),
  discount               numeric(18,4),
  shipping               numeric(18,4),
  other_charges          numeric(18,4),
  total                  numeric(18,4),
  currency               char(3),
  field_confidence       jsonb NOT NULL DEFAULT '{}'::jsonb,
  field_evidence         jsonb NOT NULL DEFAULT '{}'::jsonb,
  missing_fields         text[] NOT NULL DEFAULT '{}',
  uncertain_fields       text[] NOT NULL DEFAULT '{}',
  conflicts              jsonb NOT NULL DEFAULT '[]'::jsonb,
  review_status          text NOT NULL DEFAULT 'pending' CHECK (review_status IN (
                           'pending', 'auto_approved', 'needs_review', 'corrected', 'approved', 'rejected')),
  duplicate_key          text,
  duplicate_of_invoice_id uuid REFERENCES invoices(id) ON DELETE SET NULL,
  extraction_model       text,
  raw_extraction         jsonb,      -- original model response (restricted: admin/reviewer only)
  search_vector          tsvector GENERATED ALWAYS AS (
                           setweight(to_tsvector('simple', coalesce(invoice_number, '')), 'A') ||
                           setweight(to_tsvector('simple', coalesce(supplier_name, '')), 'A') ||
                           setweight(to_tsvector('simple', coalesce(customer_name, '')), 'B')
                         ) STORED,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, source_kind, source_index)
);
CREATE INDEX invoices_document_idx ON invoices (document_id);
CREATE INDEX invoices_number_norm_idx ON invoices (invoice_number_normalized);
CREATE INDEX invoices_duplicate_key_idx ON invoices (duplicate_key) WHERE duplicate_key IS NOT NULL;
CREATE INDEX invoices_supplier_trgm_idx ON invoices USING gin (supplier_normalized gin_trgm_ops);
CREATE INDEX invoices_date_idx ON invoices (invoice_date);
CREATE INDEX invoices_total_idx ON invoices (total);
CREATE INDEX invoices_review_idx ON invoices (review_status);
CREATE INDEX invoices_search_idx ON invoices USING gin (search_vector);
CREATE TRIGGER invoices_updated_at BEFORE UPDATE ON invoices FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE invoice_line_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id       uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  line_number      integer NOT NULL CHECK (line_number >= 1),
  description      text,
  quantity         numeric(18,4),
  unit_price       numeric(18,4),
  amount           numeric(18,4),
  source_page      integer,
  confidence       numeric(5,4),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (invoice_id, line_number)
);
CREATE TRIGGER invoice_line_items_updated_at BEFORE UPDATE ON invoice_line_items FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- validation_errors: deterministic rule outcomes per invoice
-- ---------------------------------------------------------------------------
CREATE TABLE validation_errors (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id    uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  document_id   uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  rule_code     text NOT NULL,
  severity      text NOT NULL CHECK (severity IN ('error', 'warning', 'info')),
  field         text,
  message       text NOT NULL,
  expected_value text,
  actual_value  text,
  is_resolved   boolean NOT NULL DEFAULT false,
  resolved_by   uuid REFERENCES users(id) ON DELETE SET NULL,
  resolved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX validation_errors_invoice_idx ON validation_errors (invoice_id);
CREATE INDEX validation_errors_open_idx ON validation_errors (severity, is_resolved);
CREATE TRIGGER validation_errors_updated_at BEFORE UPDATE ON validation_errors FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- document_comparisons + their discrepancies
-- ---------------------------------------------------------------------------
CREATE TABLE document_comparisons (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  left_document_id   uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  right_document_id  uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  comparison_type    text NOT NULL CHECK (comparison_type IN ('pdf_pdf', 'pdf_spreadsheet', 'generic')),
  status             text NOT NULL DEFAULT 'completed' CHECK (status IN ('completed', 'failed')),
  outcome            text NOT NULL CHECK (outcome IN ('match', 'mismatch', 'partial', 'no_match')),
  matched_pairs      integer NOT NULL DEFAULT 0,
  discrepancy_count  integer NOT NULL DEFAULT 0,
  unmatched_left     integer NOT NULL DEFAULT 0,
  unmatched_right    integer NOT NULL DEFAULT 0,
  requires_review    boolean NOT NULL DEFAULT false,
  summary            jsonb NOT NULL DEFAULT '{}'::jsonb,
  triggered_by       text NOT NULL DEFAULT 'manual' CHECK (triggered_by IN ('manual', 'automatic')),
  created_by         uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (left_document_id <> right_document_id)
);
CREATE INDEX document_comparisons_left_idx ON document_comparisons (left_document_id);
CREATE INDEX document_comparisons_right_idx ON document_comparisons (right_document_id);
CREATE TRIGGER document_comparisons_updated_at BEFORE UPDATE ON document_comparisons FOR EACH ROW EXECUTE FUNCTION set_updated_at();

CREATE TABLE comparison_discrepancies (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  comparison_id     uuid NOT NULL REFERENCES document_comparisons(id) ON DELETE CASCADE,
  left_invoice_id   uuid REFERENCES invoices(id) ON DELETE SET NULL,
  right_invoice_id  uuid REFERENCES invoices(id) ON DELETE SET NULL,
  match_basis       text NOT NULL,   -- invoice_number | supplier_date_total | unmatched
  field             text NOT NULL,
  status            text NOT NULL CHECK (status IN ('match', 'mismatch', 'missing_left', 'missing_right', 'unmatched')),
  left_value        text,
  right_value       text,
  difference        numeric(18,4),
  left_source       jsonb NOT NULL DEFAULT '{}'::jsonb,
  right_source      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX comparison_discrepancies_cmp_idx ON comparison_discrepancies (comparison_id);

-- ---------------------------------------------------------------------------
-- processing_jobs: one row per (document, stage) execution
-- ---------------------------------------------------------------------------
CREATE TABLE processing_jobs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id      uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  run_id           uuid NOT NULL,           -- groups the stages of one processing run
  stage            text NOT NULL CHECK (stage IN (
                     'DOCUMENT_UPLOAD', 'DOCUMENT_VALIDATION', 'DOCUMENT_PARSING', 'OCR_PROCESSING',
                     'AI_EXTRACTION', 'FINANCIAL_VALIDATION', 'CROSS_DOCUMENT_VERIFICATION',
                     'EMBEDDING_GENERATION', 'INDEXING', 'COMPLETION')),
  status           text NOT NULL DEFAULT 'queued' CHECK (status IN (
                     'queued', 'running', 'completed', 'failed', 'rate_limited', 'skipped', 'dead_letter')),
  queue_job_id     text,
  attempts         integer NOT NULL DEFAULT 0,
  max_attempts     integer NOT NULL DEFAULT 3,
  progress_percent numeric(5,2) NOT NULL DEFAULT 0,
  checkpoint       jsonb NOT NULL DEFAULT '{}'::jsonb,
  error_message    text,
  started_at       timestamptz,
  finished_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, stage)
);
CREATE INDEX processing_jobs_document_idx ON processing_jobs (document_id, created_at DESC);
CREATE INDEX processing_jobs_status_idx ON processing_jobs (status);
CREATE TRIGGER processing_jobs_updated_at BEFORE UPDATE ON processing_jobs FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- ---------------------------------------------------------------------------
-- processing_history: append-only audit log
-- ---------------------------------------------------------------------------
CREATE TABLE processing_history (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id   uuid REFERENCES documents(id) ON DELETE CASCADE,
  invoice_id    uuid REFERENCES invoices(id) ON DELETE SET NULL,
  actor_id      uuid REFERENCES users(id) ON DELETE SET NULL,
  actor_type    text NOT NULL CHECK (actor_type IN ('user', 'system')),
  event_type    text NOT NULL,
  stage         text,
  message       text NOT NULL,
  details       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX processing_history_document_idx ON processing_history (document_id, created_at DESC);
CREATE INDEX processing_history_event_idx ON processing_history (event_type, created_at DESC);

-- ---------------------------------------------------------------------------
-- manual_corrections: field-level edits made by reviewers
-- ---------------------------------------------------------------------------
CREATE TABLE manual_corrections (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  invoice_id    uuid NOT NULL REFERENCES invoices(id) ON DELETE CASCADE,
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  field         text NOT NULL,
  old_value     text,
  new_value     text,
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX manual_corrections_invoice_idx ON manual_corrections (invoice_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- document_embeddings: chunk-level vectors from a local embedding model
-- ---------------------------------------------------------------------------
CREATE TABLE document_embeddings (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  document_id    uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  invoice_id     uuid REFERENCES invoices(id) ON DELETE CASCADE,
  chunk_index    integer NOT NULL,
  source_type    text NOT NULL CHECK (source_type IN ('page', 'sheet', 'invoice')),
  page_number    integer,
  sheet_name     text,
  content        text NOT NULL,
  embedding      vector(384) NOT NULL,
  model          text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (document_id, chunk_index)
);
CREATE INDEX document_embeddings_hnsw_idx ON document_embeddings USING hnsw (embedding vector_cosine_ops);
CREATE INDEX document_embeddings_invoice_idx ON document_embeddings (invoice_id);

-- ---------------------------------------------------------------------------
-- sessions (server-side, revocable)
-- ---------------------------------------------------------------------------
CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   char(64) NOT NULL UNIQUE,
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
