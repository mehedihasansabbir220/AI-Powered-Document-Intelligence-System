import Decimal from "decimal.js";
import { createExtractionProvider } from "../ai";
import type { ExtractionPage, InvoiceExtractionProvider } from "../ai/provider";
import type { ExtractedInvoice } from "../ai/schema";
import { one, query, transaction } from "../db";
import { engine, type EnginePage } from "../engineClient";
import { env } from "../env";
import { relatedInvoiceIds, revalidateInvoice, withValidationLock } from "../validation/service";
import { normalizeCurrency, normalizeInvoiceNumber, normalizeSupplier } from "../validation/normalize";
import { runComparison } from "../verification/service";
import { sheetsToLedger } from "./ledger";
import type { Stage, StageJobData } from "./stages";

export interface StageContext {
  data: StageJobData;
  doc: DocumentRow;
  signal: AbortSignal;
  progress: (percent: number, checkpoint?: Record<string, unknown>) => Promise<void>;
}

export interface DocumentRow {
  id: string;
  storage_key: string;
  file_kind: "pdf" | "image" | "spreadsheet" | "csv";
  page_count: number | null;
  status: string;
  metadata: Record<string, unknown>;
}

export type DocumentFinalStatus = "completed" | "needs_review" | "failed";
/** halt=true stops the run; documentStatus sets the document's final status. */
export type StageOutcome = { status: "completed" | "skipped"; message?: string; halt?: boolean; documentStatus?: DocumentFinalStatus };

/** Run async tasks with bounded concurrency. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function withRetries<T>(attempts: number, fn: (attempt: number) => Promise<T>, signal: AbortSignal): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    if (signal.aborted) throw new Error("stage aborted (timeout)");
    try {
      return await fn(attempt);
    } catch (err) {
      lastErr = err;
      if (attempt < attempts) await new Promise((r) => setTimeout(r, 1000 * 2 ** (attempt - 1)));
    }
  }
  throw lastErr;
}

async function upsertPages(documentId: string, pages: EnginePage[]): Promise<void> {
  if (!pages.length) return;
  const rows = pages.map((p) => [
    documentId, p.page_number, p.status, p.method, p.text || null, p.char_count, p.ocr_confidence, p.width, p.height,
    JSON.stringify(p.blocks ?? []), JSON.stringify(p.tables ?? []), p.error,
  ]);
  const values: unknown[] = [];
  const tuples = rows.map((r, i) => {
    values.push(...r);
    const b = i * 12;
    return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10}::jsonb,$${b + 11}::jsonb,$${b + 12},1)`;
  });
  await query(
    `INSERT INTO document_pages (document_id, page_number, status, extraction_method, text_content, char_count, ocr_confidence, width, height, blocks, tables, error_message, attempts)
     VALUES ${tuples.join(",")}
     ON CONFLICT (document_id, page_number) DO UPDATE SET
       status = EXCLUDED.status, extraction_method = EXCLUDED.extraction_method, text_content = EXCLUDED.text_content,
       char_count = EXCLUDED.char_count, ocr_confidence = EXCLUDED.ocr_confidence, width = EXCLUDED.width, height = EXCLUDED.height,
       blocks = EXCLUDED.blocks, tables = EXCLUDED.tables, error_message = EXCLUDED.error_message,
       attempts = document_pages.attempts + 1`,
    values,
  );
}

async function refreshPageCounters(documentId: string): Promise<void> {
  await query(
    `UPDATE documents d SET
       pages_completed = s.done, pages_failed = s.failed
     FROM (SELECT count(*) FILTER (WHERE status IN ('text_extracted','ocr_completed','empty')) AS done,
                  count(*) FILTER (WHERE status = 'failed') AS failed
             FROM document_pages WHERE document_id = $1) s
     WHERE d.id = $1`,
    [documentId],
  );
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

// ---------------------------------------------------------------------------
// DOCUMENT_VALIDATION
// ---------------------------------------------------------------------------
async function documentValidation(ctx: StageContext): Promise<StageOutcome> {
  const res = await engine.validate(ctx.doc.storage_key);
  if (!res.valid) {
    await query("UPDATE documents SET error_message = $2 WHERE id = $1", [ctx.doc.id, res.reason ?? "File failed validation"]);
    return { status: "completed", halt: true, documentStatus: "failed", message: res.reason ?? "invalid file" };
  }
  if (res.file_kind !== ctx.doc.file_kind) {
    await query("UPDATE documents SET error_message = $2 WHERE id = $1", [ctx.doc.id, `File content (${res.file_kind}) does not match upload type (${ctx.doc.file_kind})`]);
    return { status: "completed", halt: true, documentStatus: "failed", message: "type mismatch" };
  }
  await query(
    `UPDATE documents SET page_count = $2, metadata = metadata || $3::jsonb WHERE id = $1`,
    [ctx.doc.id, res.page_count, JSON.stringify({ detected_type: res.detected_type, sheet_names: res.sheet_names ?? undefined })],
  );
  return { status: "completed", message: `valid ${res.detected_type}` };
}

// ---------------------------------------------------------------------------
// DOCUMENT_PARSING (page-level, batched, checkpointed, bounded concurrency)
// ---------------------------------------------------------------------------
async function documentParsing(ctx: StageContext): Promise<StageOutcome> {
  const { doc } = ctx;
  const e = env();
  if (doc.file_kind === "spreadsheet" || doc.file_kind === "csv") {
    const res = await engine.spreadsheet(doc.storage_key);
    await transaction(async (client) => {
      await client.query("DELETE FROM document_sheets WHERE document_id = $1", [doc.id]);
      for (const s of res.sheets) {
        const text = s.rows
          .slice(0, 2000)
          .map((r) => Object.entries(r.cells).filter(([, c]) => c.type !== "empty").map(([h, c]) => `${h}: ${c.raw}`).join(" | "))
          .join("\n");
        await client.query(
          `INSERT INTO document_sheets (document_id, sheet_index, sheet_name, header_row, columns, row_count, rows, text_content)
           VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8)`,
          [doc.id, s.sheet_index, s.sheet_name, s.header_row, JSON.stringify(s.columns), s.row_count, JSON.stringify(s.rows), text],
        );
      }
      await client.query("UPDATE documents SET page_count = $2, pages_completed = $2 WHERE id = $1", [doc.id, res.sheets.length]);
    });
    await ctx.progress(100);
    return { status: "completed", message: `${res.sheets.length} sheet(s), ${res.sheets.reduce((n, s) => n + s.row_count, 0)} rows` };
  }

  const pageCount = (await one<{ page_count: number }>("SELECT page_count FROM documents WHERE id = $1", [doc.id]))?.page_count ?? 0;
  if (!pageCount) return { status: "completed", halt: true, documentStatus: "failed", message: "document has no pages" };

  if (doc.file_kind === "image") {
    // Images (and multi-frame TIFF) always go to OCR.
    await query(
      `INSERT INTO document_pages (document_id, page_number, status)
       SELECT $1, g, 'needs_ocr' FROM generate_series(1, $2) g
       ON CONFLICT (document_id, page_number) DO NOTHING`,
      [doc.id, pageCount],
    );
    await ctx.progress(100);
    return { status: "completed", message: `${pageCount} image frame(s) queued for OCR` };
  }

  // Checkpoint: skip pages that were already parsed in a previous attempt/run.
  const done = new Set(
    (await query<{ page_number: number }>(
      `SELECT page_number FROM document_pages WHERE document_id = $1 AND status IN ('text_extracted','needs_ocr','ocr_completed','empty')`,
      [doc.id],
    )).map((r) => r.page_number),
  );
  const todo = Array.from({ length: pageCount }, (_, i) => i + 1).filter((p) => ctx.data.mode === "full" || !done.has(p));
  const batches: [number, number][] = [];
  for (const group of chunk(todo, e.PAGE_BATCH_SIZE)) {
    // Split non-contiguous groups so every request is a contiguous range.
    let start = group[0];
    for (let i = 1; i <= group.length; i++) {
      if (i === group.length || group[i] !== group[i - 1] + 1) {
        batches.push([start, group[i - 1]]);
        start = group[i];
      }
    }
  }
  let processed = pageCount - todo.length;
  let failedBatches = 0;
  await mapLimit(batches, e.PAGE_BATCH_CONCURRENCY, async ([start, end]) => {
    try {
      const res = await withRetries(3, () => engine.pdfPages(doc.storage_key, start, end), ctx.signal);
      await upsertPages(doc.id, res.pages);
    } catch (err) {
      // Failure isolation: mark only this batch's pages failed and continue.
      failedBatches++;
      const failed: EnginePage[] = [];
      for (let p = start; p <= end; p++) {
        failed.push({ page_number: p, status: "failed", method: null, text: "", char_count: 0, width: null, height: null, ocr_confidence: null, blocks: [], tables: [], error: (err as Error).message.slice(0, 500) });
      }
      await upsertPages(doc.id, failed);
    }
    processed += end - start + 1;
    await refreshPageCounters(doc.id);
    await ctx.progress((processed / pageCount) * 100, { pages_parsed: processed });
  });
  await refreshPageCounters(doc.id);
  return { status: "completed", message: `${todo.length} page(s) parsed in ${batches.length} batch(es); ${failedBatches} batch(es) failed` };
}

// ---------------------------------------------------------------------------
// OCR_PROCESSING
// ---------------------------------------------------------------------------
async function ocrProcessing(ctx: StageContext): Promise<StageOutcome> {
  const { doc } = ctx;
  if (doc.file_kind === "spreadsheet" || doc.file_kind === "csv") return { status: "skipped", message: "not applicable" };
  const pending = (await query<{ page_number: number }>(
    `SELECT page_number FROM document_pages
      WHERE document_id = $1 AND (status = 'needs_ocr' OR (status = 'failed' AND extraction_method = 'ocr' AND attempts < 3))
      ORDER BY page_number`,
    [doc.id],
  )).map((r) => r.page_number);
  if (!pending.length) return { status: "skipped", message: "no pages require OCR" };
  const kind = doc.file_kind === "pdf" ? "pdf" : "image";
  let processed = 0;
  let failed = 0;
  // OCR is CPU-bound in the engine; batches run sequentially to keep memory bounded.
  for (const batch of chunk(pending, env().OCR_BATCH_SIZE)) {
    if (ctx.signal.aborted) throw new Error("OCR stage timed out");
    try {
      const res = await withRetries(2, () => engine.ocrPages(doc.storage_key, kind, batch), ctx.signal);
      failed += res.pages.filter((p) => p.status === "failed").length;
      await upsertPages(doc.id, res.pages);
    } catch (err) {
      failed += batch.length;
      await upsertPages(doc.id, batch.map((p) => ({ page_number: p, status: "failed" as const, method: "ocr" as const, text: "", char_count: 0, width: null, height: null, ocr_confidence: null, blocks: [], tables: [], error: (err as Error).message.slice(0, 500) })));
    }
    processed += batch.length;
    await refreshPageCounters(doc.id);
    await ctx.progress((processed / pending.length) * 100, { ocr_pages_processed: processed });
  }
  return { status: "completed", message: `OCR on ${pending.length} page(s), ${failed} failed` };
}

// ---------------------------------------------------------------------------
// AI_EXTRACTION
// ---------------------------------------------------------------------------
interface AiCheckpoint {
  chunks: Record<string, { invoices: ExtractedInvoice[]; model: string; prompt_version: string; raw: unknown }>;
}

function buildChunks(pages: ExtractionPage[], maxPages: number, maxChars: number): ExtractionPage[][] {
  const chunks: ExtractionPage[][] = [];
  let current: ExtractionPage[] = [];
  let chars = 0;
  for (const p of pages) {
    const len = p.text.length + JSON.stringify(p.tables ?? []).length;
    if (current.length && (current.length >= maxPages || chars + len > maxChars)) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push({ ...p, text: p.text.slice(0, maxChars) });
    chars += len;
  }
  if (current.length) chunks.push(current);
  return chunks;
}

/** Merge partial invoices that continue across chunk boundaries (same normalized number). */
export function mergeInvoices(list: ExtractedInvoice[]): ExtractedInvoice[] {
  const out: ExtractedInvoice[] = [];
  for (const inv of list) {
    const key = normalizeInvoiceNumber(inv.invoice_number);
    const prev = key ? out.find((o) => normalizeInvoiceNumber(o.invoice_number) === key && normalizeSupplier(o.supplier_name) === normalizeSupplier(inv.supplier_name ?? o.supplier_name)) : undefined;
    if (!prev) {
      out.push(structuredClone(inv));
      continue;
    }
    const conflicts = [...prev.conflicts];
    for (const f of ["invoice_date", "supplier_name", "customer_name", "subtotal", "tax", "discount", "shipping", "other_charges", "total", "currency"] as const) {
      const a = prev[f];
      const b = inv[f];
      if (a === null && b !== null) (prev as Record<string, unknown>)[f] = b;
      else if (a !== null && b !== null && String(a) !== String(b)) conflicts.push({ field: f, values: [String(a), String(b)], note: "Different values on different pages" });
    }
    prev.conflicts = conflicts;
    prev.line_items.push(...inv.line_items);
    prev.source_pages = [...new Set([...prev.source_pages, ...inv.source_pages])].sort((x, y) => x - y);
    prev.evidence.push(...inv.evidence);
    prev.uncertain_fields = [...new Set([...prev.uncertain_fields, ...inv.uncertain_fields])];
  }
  for (const inv of out) {
    inv.missing_fields = (["invoice_number", "invoice_date", "supplier_name", "customer_name", "subtotal", "tax", "total", "currency"] as const).filter((f) => inv[f] === null);
  }
  return out;
}

const money = (v: number | null) => (v === null || v === undefined ? null : new Decimal(v.toString()).toFixed(4));
/** A discount is the amount deducted; documents print it as "-59.00", "(59.00)" or "59.00". Store it positive. */
const discountMoney = (v: number | null) => (v === null || v === undefined ? null : new Decimal(v.toString()).abs().toFixed(4));

async function aiExtraction(ctx: StageContext, providerFactory: () => InvoiceExtractionProvider = createExtractionProvider): Promise<StageOutcome> {
  const { doc } = ctx;
  const protectedCount = (await one<{ n: number }>(
    `SELECT count(*)::int AS n FROM invoices WHERE document_id = $1 AND review_status IN ('corrected','approved')`, [doc.id],
  ))!.n;
  if (protectedCount > 0 && ctx.data.mode !== "full") {
    return { status: "skipped", message: "invoices already reviewed/corrected; use full reprocess to re-extract" };
  }

  if (doc.file_kind === "spreadsheet" || doc.file_kind === "csv") {
    const sheets = await query<{ sheet_name: string; sheet_index: number; header_row: number | null; columns: never; row_count: number; rows: never }>(
      "SELECT sheet_index, sheet_name, header_row, columns, row_count, rows FROM document_sheets WHERE document_id = $1 ORDER BY sheet_index", [doc.id],
    );
    const { records, unmappedSheets } = sheetsToLedger(sheets as never);
    await transaction(async (client) => {
      await client.query("DELETE FROM invoices WHERE document_id = $1", [doc.id]);
      for (const r of records) {
        await client.query(
          `INSERT INTO invoices (document_id, source_kind, source_index, source_sheet, source_row, invoice_number, invoice_number_normalized,
             invoice_date, supplier_name, supplier_normalized, customer_name, subtotal, tax, total, currency, field_evidence,
             missing_fields, uncertain_fields, extraction_model)
           VALUES ($1,'ledger_row',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,'deterministic-column-mapping')`,
          [doc.id, r.source_index, r.source_sheet, r.source_row, r.invoice_number, normalizeInvoiceNumber(r.invoice_number), r.invoice_date,
            r.supplier_name, normalizeSupplier(r.supplier_name), r.customer_name, r.subtotal, r.tax, r.total, r.currency,
            JSON.stringify(r.field_evidence), r.missing_fields, r.uncertain_fields],
        );
      }
      await client.query(`UPDATE documents SET metadata = metadata || $2::jsonb WHERE id = $1`, [doc.id, JSON.stringify({ unmapped_sheets: unmappedSheets })]);
    });
    return { status: "completed", message: `${records.length} ledger row(s) mapped; ${unmappedSheets.length} sheet(s) without invoice columns` };
  }

  const pages = await query<{ page_number: number; text_content: string; tables: unknown[] }>(
    `SELECT page_number, text_content, tables FROM document_pages
      WHERE document_id = $1 AND status IN ('text_extracted','ocr_completed') AND char_count > 0 ORDER BY page_number`,
    [doc.id],
  );
  if (!pages.length) return { status: "completed", message: "no text available for extraction" };

  const e = env();
  const chunks = buildChunks(pages.map((p) => ({ page_number: p.page_number, text: p.text_content, tables: p.tables })), e.GEMINI_MAX_PAGES_PER_REQUEST, e.GEMINI_MAX_CHARS_PER_REQUEST);
  const docMeta = (await one<{ metadata: { ai_checkpoint?: AiCheckpoint } }>("SELECT metadata FROM documents WHERE id = $1", [doc.id]))!.metadata;
  const checkpoint: AiCheckpoint = ctx.data.mode === "full" ? { chunks: {} } : docMeta.ai_checkpoint ?? { chunks: {} };
  const provider = providerFactory(); // throws AiProviderError("config") if not free-tier compliant

  let completed = 0;
  for (const c of chunks) {
    const key = `${c[0].page_number}-${c[c.length - 1].page_number}`;
    if (!checkpoint.chunks[key]) {
      // Stop spending free-tier quota as soon as this run is superseded (reprocess) or cancelled.
      const run = await one<{ run: string | null }>("SELECT metadata->>'current_run_id' AS run FROM documents WHERE id = $1", [doc.id]);
      if (run?.run !== ctx.data.runId) return { status: "skipped", message: "run superseded or cancelled; extraction stopped", halt: true };
      const out = await provider.extractInvoices(c, ctx.signal);
      checkpoint.chunks[key] = { invoices: out.result.invoices, model: out.model, prompt_version: out.promptVersion, raw: out.rawResponse };
      // Persist after every chunk so a quota stop resumes where it left off.
      await query(`UPDATE documents SET metadata = jsonb_set(metadata, '{ai_checkpoint}', $2::jsonb) WHERE id = $1`, [doc.id, JSON.stringify(checkpoint)]);
    }
    completed++;
    await ctx.progress((completed / chunks.length) * 100, { ai_chunks_completed: completed, ai_chunks_total: chunks.length });
  }

  const ordered = Object.entries(checkpoint.chunks).sort(([a], [b]) => Number(a.split("-")[0]) - Number(b.split("-")[0]));
  const merged = mergeInvoices(ordered.flatMap(([, v]) => v.invoices));
  const model = ordered[0]?.[1].model ?? provider.model;

  await transaction(async (client) => {
    await client.query("DELETE FROM invoices WHERE document_id = $1", [doc.id]);
    for (const [index, inv] of merged.entries()) {
      const confidence: Record<string, number> = {};
      const evidence: Record<string, { page: number | null; text: string | null }> = {};
      for (const ev of inv.evidence) {
        confidence[ev.field] = Math.min(confidence[ev.field] ?? 1, ev.confidence);
        evidence[ev.field] ??= { page: ev.page, text: ev.text };
      }
      const currency = normalizeCurrency(inv.currency);
      const row = await client.query<{ id: string }>(
        `INSERT INTO invoices (document_id, source_kind, source_index, source_pages, invoice_number, invoice_number_normalized, invoice_date,
           supplier_name, supplier_normalized, customer_name, subtotal, tax, discount, shipping, other_charges, total, currency,
           field_confidence, field_evidence, missing_fields, uncertain_fields, conflicts, extraction_model, raw_extraction)
         VALUES ($1,'document',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17::jsonb,$18::jsonb,$19,$20,$21::jsonb,$22,$23::jsonb)
         RETURNING id`,
        [doc.id, index, inv.source_pages, inv.invoice_number, normalizeInvoiceNumber(inv.invoice_number), inv.invoice_date,
          inv.supplier_name, normalizeSupplier(inv.supplier_name), inv.customer_name, money(inv.subtotal), money(inv.tax), discountMoney(inv.discount),
          money(inv.shipping), money(inv.other_charges), money(inv.total), currency, JSON.stringify(confidence), JSON.stringify(evidence),
          inv.missing_fields, inv.currency && !currency ? [...inv.uncertain_fields, "currency"] : inv.uncertain_fields,
          JSON.stringify(inv.conflicts), model, JSON.stringify({ invoice: inv, chunks: ordered.map(([k, v]) => ({ pages: k, prompt_version: v.prompt_version, response: v.raw })) })],
      );
      for (const [li, item] of inv.line_items.entries()) {
        await client.query(
          `INSERT INTO invoice_line_items (invoice_id, line_number, description, quantity, unit_price, amount, source_page)
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [row.rows[0].id, li + 1, item.description, money(item.quantity), money(item.unit_price), money(item.amount), item.source_page],
        );
      }
    }
  });
  return { status: "completed", message: `${merged.length} invoice(s) extracted from ${chunks.length} request chunk(s) with ${model}` };
}

// ---------------------------------------------------------------------------
// FINANCIAL_VALIDATION + duplicate detection
// ---------------------------------------------------------------------------
async function financialValidation(ctx: StageContext): Promise<StageOutcome> {
  const invoices = await query<{ id: string }>("SELECT id FROM invoices WHERE document_id = $1 ORDER BY source_index", [ctx.doc.id]);
  return withValidationLock(async () => {
    let flagged = 0;
    for (const [i, inv] of invoices.entries()) {
      const { reviewStatus } = await revalidateInvoice(inv.id);
      if (reviewStatus === "needs_review") flagged++;
      await ctx.progress(((i + 1) / invoices.length) * 100);
    }
    // Re-check related invoices in other documents so duplicate flags are order-independent.
    const related = await relatedInvoiceIds(invoices.map((i) => i.id));
    for (const id of related) await revalidateInvoice(id);
    return { status: "completed", message: `${invoices.length} invoice(s) validated, ${flagged} need review; ${related.length} related invoice(s) re-checked` };
  });
}

// ---------------------------------------------------------------------------
// CROSS_DOCUMENT_VERIFICATION (automatic: documents sharing invoice numbers)
// ---------------------------------------------------------------------------
async function crossDocumentVerification(ctx: StageContext): Promise<StageOutcome> {
  const others = await query<{ document_id: string }>(
    `SELECT DISTINCT o.document_id FROM invoices i
       JOIN invoices o ON o.invoice_number_normalized = i.invoice_number_normalized AND o.document_id <> i.document_id
      WHERE i.document_id = $1 AND i.invoice_number_normalized IS NOT NULL
      LIMIT 20`,
    [ctx.doc.id],
  );
  if (!others.length) return { status: "skipped", message: "no related documents found" };
  for (const o of others) await runComparison(ctx.doc.id, o.document_id, { triggeredBy: "automatic", userId: null });
  return { status: "completed", message: `compared against ${others.length} related document(s)` };
}

// ---------------------------------------------------------------------------
// EMBEDDING_GENERATION (local open-source model via the engine)
// ---------------------------------------------------------------------------
function splitText(text: string, size = 1500, overlap = 150): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i += size - overlap) {
    out.push(text.slice(i, i + size));
    if (i + size >= text.length) break;
  }
  return out;
}

async function embeddingGeneration(ctx: StageContext): Promise<StageOutcome> {
  const { doc } = ctx;
  interface ChunkRow { source_type: "page" | "sheet" | "invoice"; page_number: number | null; sheet_name: string | null; invoice_id: string | null; content: string }
  const chunks: ChunkRow[] = [];
  const invoices = await query<{ id: string; invoice_number: string | null; supplier_name: string | null; customer_name: string | null; invoice_date: string | null; total: string | null; currency: string | null; source_pages: number[]; source_sheet: string | null; source_row: number | null }>(
    "SELECT id, invoice_number, supplier_name, customer_name, invoice_date, total, currency, source_pages, source_sheet, source_row FROM invoices WHERE document_id = $1", [doc.id],
  );
  for (const inv of invoices) {
    const items = await query<{ description: string | null }>("SELECT description FROM invoice_line_items WHERE invoice_id = $1 ORDER BY line_number", [inv.id]);
    chunks.push({
      source_type: "invoice", page_number: inv.source_pages[0] ?? null, sheet_name: inv.source_sheet, invoice_id: inv.id,
      content: `Invoice ${inv.invoice_number ?? "(no number)"} from ${inv.supplier_name ?? "unknown supplier"} to ${inv.customer_name ?? "unknown customer"} dated ${inv.invoice_date ?? "unknown"}, total ${inv.total ?? "?"} ${inv.currency ?? ""}. Items: ${items.map((i) => i.description).filter(Boolean).join("; ")}`,
    });
  }
  if (doc.file_kind === "pdf" || doc.file_kind === "image") {
    const pages = await query<{ page_number: number; text_content: string }>(
      "SELECT page_number, text_content FROM document_pages WHERE document_id = $1 AND char_count > 0 ORDER BY page_number", [doc.id],
    );
    for (const p of pages) for (const t of splitText(p.text_content)) chunks.push({ source_type: "page", page_number: p.page_number, sheet_name: null, invoice_id: null, content: t });
  } else {
    const sheets = await query<{ sheet_name: string; text_content: string | null }>("SELECT sheet_name, text_content FROM document_sheets WHERE document_id = $1", [doc.id]);
    for (const s of sheets) for (const t of splitText(s.text_content ?? "")) if (t.trim()) chunks.push({ source_type: "sheet", page_number: null, sheet_name: s.sheet_name, invoice_id: null, content: t });
  }
  if (!chunks.length) return { status: "skipped", message: "no content to embed" };

  await query("DELETE FROM document_embeddings WHERE document_id = $1", [doc.id]);
  let done = 0;
  for (const [batchIndex, batch] of chunk(chunks, 32).entries()) {
    const res = await withRetries(2, () => engine.embed(batch.map((c) => c.content)), ctx.signal);
    const values: unknown[] = [];
    const tuples = batch.map((c, i) => {
      const b = i * 9;
      values.push(doc.id, c.invoice_id, batchIndex * 32 + i, c.source_type, c.page_number, c.sheet_name, c.content, `[${res.vectors[i].join(",")}]`, res.model);
      return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8}::vector,$${b + 9})`;
    });
    await query(
      `INSERT INTO document_embeddings (document_id, invoice_id, chunk_index, source_type, page_number, sheet_name, content, embedding, model)
       VALUES ${tuples.join(",")} ON CONFLICT (document_id, chunk_index) DO NOTHING`,
      values,
    );
    done += batch.length;
    await ctx.progress((done / chunks.length) * 100);
  }
  return { status: "completed", message: `${chunks.length} chunk(s) embedded` };
}

// ---------------------------------------------------------------------------
// INDEXING + COMPLETION
// ---------------------------------------------------------------------------
async function indexing(ctx: StageContext): Promise<StageOutcome> {
  // Full-text vectors are generated columns; here we compute the document summary used by the dashboard/search.
  const summary = await one<{ invoice_count: number; needs_review: number; totals: Record<string, string> | null }>(
    `SELECT (SELECT count(*)::int FROM invoices WHERE document_id = $1) AS invoice_count,
            (SELECT count(*)::int FROM invoices WHERE document_id = $1 AND review_status = 'needs_review') AS needs_review,
            (SELECT jsonb_object_agg(coalesce(currency, 'UNKNOWN'), total_sum::text)
               FROM (SELECT currency, sum(total) AS total_sum FROM invoices
                      WHERE document_id = $1 AND source_kind = 'document' AND total IS NOT NULL GROUP BY currency) g) AS totals`,
    [ctx.doc.id],
  );
  await query(`UPDATE documents SET metadata = metadata || $2::jsonb WHERE id = $1`, [ctx.doc.id, JSON.stringify({ summary })]);
  return { status: "completed", message: `${summary?.invoice_count ?? 0} invoice(s) indexed` };
}

async function completion(ctx: StageContext): Promise<StageOutcome> {
  const s = await one<{ invoices: number; review: number; failed_pages: number; ok_pages: number; sheets: number; failed_stages: number }>(
    `SELECT (SELECT count(*)::int FROM invoices WHERE document_id = $1) AS invoices,
            (SELECT count(*)::int FROM invoices WHERE document_id = $1 AND review_status = 'needs_review') AS review,
            (SELECT count(*)::int FROM document_pages WHERE document_id = $1 AND status = 'failed') AS failed_pages,
            (SELECT count(*)::int FROM document_pages WHERE document_id = $1 AND status IN ('text_extracted','ocr_completed')) AS ok_pages,
            (SELECT count(*)::int FROM document_sheets WHERE document_id = $1) AS sheets,
            (SELECT count(*)::int FROM processing_jobs WHERE run_id = $2 AND status = 'failed') AS failed_stages`,
    [ctx.doc.id, ctx.data.runId],
  );
  const status: DocumentFinalStatus = !s ? "failed"
    : s.ok_pages === 0 && s.sheets === 0 ? "failed"
    : s.review > 0 || s.failed_pages > 0 || s.failed_stages > 0 || s.invoices === 0 ? "needs_review"
    : "completed";
  return { status: "completed", documentStatus: status, message: `final status ${status}` };
}

let extractionProviderFactory: () => InvoiceExtractionProvider = createExtractionProvider;
/** Test seam: replace the AI provider (e.g. with a stub that simulates quota exhaustion). */
export function setExtractionProviderFactory(factory: (() => InvoiceExtractionProvider) | null): void {
  extractionProviderFactory = factory ?? createExtractionProvider;
}

export const PROCESSORS: Record<Exclude<Stage, "DOCUMENT_UPLOAD">, (ctx: StageContext) => Promise<StageOutcome>> = {
  DOCUMENT_VALIDATION: documentValidation,
  DOCUMENT_PARSING: documentParsing,
  OCR_PROCESSING: ocrProcessing,
  AI_EXTRACTION: (ctx) => aiExtraction(ctx, extractionProviderFactory),
  FINANCIAL_VALIDATION: financialValidation,
  CROSS_DOCUMENT_VERIFICATION: crossDocumentVerification,
  EMBEDDING_GENERATION: embeddingGeneration,
  INDEXING: indexing,
  COMPLETION: completion,
};

export { aiExtraction };
