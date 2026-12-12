import { UnrecoverableError } from "bullmq";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { AiProviderError } from "@/server/ai/errors";
import type { ExtractionPage, InvoiceExtractionProvider } from "@/server/ai/provider";
import type { ExtractedInvoice } from "@/server/ai/schema";
import { one, pool, query } from "@/server/db";
import { setExtractionProviderFactory } from "@/server/pipeline/processors";
import { processStageJob } from "@/server/pipeline/runner";
import type { Stage } from "@/server/pipeline/stages";
import { pipelineQueue } from "@/server/queue";
import { redis } from "@/server/redis";
import { fakeJob, makeUser, seedLedger, seedParsedDocument } from "./helpers";

const invoice = (o: Partial<ExtractedInvoice> = {}): ExtractedInvoice => ({
  invoice_number: "INV-2026-0042", invoice_date: "2026-11-15", supplier_name: "Northwind Analytics Ltd", customer_name: "Contoso Retail",
  subtotal: 3000, tax: 300, discount: null, shipping: null, other_charges: null, total: 3300, currency: "USD",
  line_items: [
    { description: "Data pipeline setup", quantity: 2, unit_price: 1250, amount: 2500, source_page: 1 },
    { description: "Monthly support", quantity: 1, unit_price: 500, amount: 500, source_page: 1 },
  ],
  source_pages: [1], evidence: [{ field: "total", page: 1, text: "Total: USD 3,300.00", confidence: 0.97 }],
  missing_fields: [], uncertain_fields: [], conflicts: [], ...o,
});

/** Stub provider: returns scripted results per call; never touches the network. */
function stubProvider(script: ((pages: ExtractionPage[]) => ExtractedInvoice[] | Error)[]): InvoiceExtractionProvider & { calls: ExtractionPage[][] } {
  const calls: ExtractionPage[][] = [];
  return {
    name: "stub", model: "stub-model", calls,
    async extractInvoices(pages) {
      calls.push(pages);
      const step = script[Math.min(calls.length - 1, script.length - 1)](pages);
      if (step instanceof Error) throw step;
      return { result: { invoices: step }, rawResponse: { stub: true }, model: "stub-model", promptVersion: "test", attempts: 1 };
    },
  };
}

async function runStages(docId: string, runId: string, stages: Stage[]) {
  for (const stage of stages) await processStageJob(fakeJob({ documentId: docId, runId, stage, mode: "resume" }));
}

let owner: { id: string };

beforeAll(async () => {
  owner = await makeUser("admin");
});
afterEach(() => setExtractionProviderFactory(null));
afterAll(async () => {
  await pipelineQueue().obliterate({ force: true }).catch(() => undefined);
  await pipelineQueue().close();
  redis().disconnect();
  await pool().end();
});

describe("pipeline: extraction -> validation -> verification -> completion", () => {
  it("extracts, validates with Decimal rules, detects duplicates and routes to review", async () => {
    setExtractionProviderFactory(() => stubProvider([() => [invoice({ total: 3350 })]]));
    const a = await seedParsedDocument(owner.id, ["INVOICE INV-2026-0042 Northwind ... Total USD 3,350.00"]);
    await runStages(a.docId, a.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]);

    const inv = await one<{ id: string; total: string; review_status: string; supplier_normalized: string; raw_extraction: unknown }>(
      "SELECT id, total, review_status, supplier_normalized, raw_extraction FROM invoices WHERE document_id = $1", [a.docId],
    );
    expect(inv).toMatchObject({ total: "3350.0000", review_status: "needs_review", supplier_normalized: "northwind analytics" });
    expect(inv!.raw_extraction).toBeTruthy(); // original model response stored for debugging
    const errors = await query<{ rule_code: string; expected_value: string }>("SELECT rule_code, expected_value FROM validation_errors WHERE invoice_id = $1", [inv!.id]);
    expect(errors).toContainEqual(expect.objectContaining({ rule_code: "TOTAL_MISMATCH", expected_value: "3300.00" }));
    const items = await query("SELECT * FROM invoice_line_items WHERE invoice_id = $1", [inv!.id]);
    expect(items).toHaveLength(2);

    // A second, byte-different document with the exact same invoice -> DUPLICATE_INVOICE
    setExtractionProviderFactory(() => stubProvider([() => [invoice({ total: 3350, supplier_name: "NORTHWIND ANALYTICS LIMITED", invoice_number: "inv 2026-0042" })]]));
    const b = await seedParsedDocument(owner.id, ["copy of invoice"], "invoice-copy.pdf");
    await runStages(b.docId, b.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION", "CROSS_DOCUMENT_VERIFICATION"]);
    const dup = await one<{ duplicate_of_invoice_id: string }>("SELECT duplicate_of_invoice_id FROM invoices WHERE document_id = $1", [b.docId]);
    expect(dup!.duplicate_of_invoice_id).toBe(inv!.id);
    const dupErr = await one("SELECT 1 FROM validation_errors v JOIN invoices i ON i.id = v.invoice_id WHERE i.document_id = $1 AND v.rule_code = 'DUPLICATE_INVOICE'", [b.docId]);
    expect(dupErr).toBeTruthy();

    // Automatic cross-document verification found the shared invoice number
    const cmp = await one<{ comparison_type: string; outcome: string; triggered_by: string }>(
      "SELECT comparison_type, outcome, triggered_by FROM document_comparisons WHERE left_document_id = $1 OR right_document_id = $1", [b.docId],
    );
    expect(cmp).toMatchObject({ comparison_type: "pdf_pdf", outcome: "match", triggered_by: "automatic" });

    // Completion: needs_review because of open errors
    await runStages(b.docId, b.runId, ["INDEXING", "COMPLETION"]);
    const doc = await one<{ status: string; progress_percent: string }>("SELECT status, progress_percent FROM documents WHERE id = $1", [b.docId]);
    expect(doc).toMatchObject({ status: "needs_review", progress_percent: "100.00" });
  });

  it("never treats similar-but-different invoices as exact duplicates", async () => {
    setExtractionProviderFactory(() => stubProvider([() => [invoice({ invoice_number: "SIM-1", total: 100, subtotal: 100, tax: 0, line_items: [] })]]));
    const a = await seedParsedDocument(owner.id, ["a"]);
    await runStages(a.docId, a.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]);
    setExtractionProviderFactory(() => stubProvider([() => [invoice({ invoice_number: "SIM-1", total: 150, subtotal: 150, tax: 0, line_items: [] })]]));
    const b = await seedParsedDocument(owner.id, ["b"]);
    await runStages(b.docId, b.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]);
    const rules = (await query<{ rule_code: string; severity: string }>(
      "SELECT v.rule_code, v.severity FROM validation_errors v JOIN invoices i ON i.id = v.invoice_id WHERE i.document_id = $1", [b.docId],
    ));
    expect(rules).toContainEqual({ rule_code: "POSSIBLE_DUPLICATE", severity: "warning" });
    expect(rules.map((r) => r.rule_code)).not.toContain("DUPLICATE_INVOICE");
  });

  it("flags duplicates independently of the order documents finish validation (regression)", async () => {
    // Reproduces the end-to-end race: all three are extracted first, then validated in the worst order.
    const mk = async (o: Partial<ExtractedInvoice>) => {
      setExtractionProviderFactory(() => stubProvider([() => [invoice({ invoice_number: "RACE-1", line_items: [], ...o })]]));
      const d = await seedParsedDocument(owner.id, ["x"]);
      await runStages(d.docId, d.runId, ["AI_EXTRACTION"]);
      return d;
    };
    const original = await mk({});                       // created first
    const variant = await mk({ tax: 350, total: 3350 }); // same number, different amounts
    const copy = await mk({});                           // exact copy of the original
    await runStages(variant.docId, variant.runId, ["FINANCIAL_VALIDATION"]);
    await runStages(copy.docId, copy.runId, ["FINANCIAL_VALIDATION"]);
    await runStages(original.docId, original.runId, ["FINANCIAL_VALIDATION"]);

    const rulesFor = async (docId: string) =>
      (await query<{ rule_code: string }>("SELECT v.rule_code FROM validation_errors v JOIN invoices i ON i.id = v.invoice_id WHERE i.document_id = $1 AND NOT v.is_resolved", [docId])).map((r) => r.rule_code);
    const dupOf = async (docId: string) => (await one<{ d: string | null }>("SELECT duplicate_of_invoice_id AS d FROM invoices WHERE document_id = $1", [docId]))!.d;
    const originalId = (await one<{ id: string }>("SELECT id FROM invoices WHERE document_id = $1", [original.docId]))!.id;

    expect(await dupOf(copy.docId)).toBe(originalId);           // the later exact copy is the duplicate
    expect(await dupOf(original.docId)).toBeNull();             // the earliest stays the original
    expect(await rulesFor(original.docId)).not.toContain("DUPLICATE_INVOICE");
    expect(await rulesFor(copy.docId)).toContain("DUPLICATE_INVOICE");
    expect(await rulesFor(variant.docId)).toContain("POSSIBLE_DUPLICATE"); // validated first, still flagged
  });

  it("does not flag the original as a possible duplicate when only an exact later copy exists; stores discounts positive", async () => {
    const mk = async () => {
      setExtractionProviderFactory(() => stubProvider([() => [invoice({ invoice_number: "ORIG-1", line_items: [], subtotal: 100, discount: -10, tax: 9, total: 99 })]]));
      const d = await seedParsedDocument(owner.id, ["x"]);
      await runStages(d.docId, d.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]);
      return d;
    };
    const original = await mk();
    const copy = await mk();
    const rulesFor = async (docId: string) =>
      (await query<{ rule_code: string }>("SELECT v.rule_code FROM validation_errors v JOIN invoices i ON i.id = v.invoice_id WHERE i.document_id = $1 AND NOT v.is_resolved", [docId])).map((r) => r.rule_code);
    expect(await rulesFor(original.docId)).toEqual([]);
    expect(await rulesFor(copy.docId)).toEqual(["DUPLICATE_INVOICE"]);
    const stored = await one<{ discount: string }>("SELECT discount FROM invoices WHERE document_id = $1", [original.docId]);
    expect(stored!.discount).toBe("10.0000"); // printed as "-10.00", stored as the amount deducted
  });

  it("stops AI extraction between requests when the run is cancelled, without touching the document", async () => {
    const pages = Array.from({ length: 30 }, (_, i) => `page ${i + 1} text`);
    const { docId, runId } = await seedParsedDocument(owner.id, pages);
    const calls: unknown[] = [];
    const provider = {
      name: "stub", model: "stub-model",
      async extractInvoices(p: ExtractionPage[]) {
        calls.push(p);
        // cancel the run while the first request is in flight
        await query(`UPDATE documents SET status = 'failed', metadata = metadata || '{"current_run_id": "cancelled"}'::jsonb WHERE id = $1`, [docId]);
        return { result: { invoices: [] }, rawResponse: {}, model: "stub-model", promptVersion: "t", attempts: 1 };
      },
    };
    setExtractionProviderFactory(() => provider);
    await runStages(docId, runId, ["AI_EXTRACTION"]);
    expect(calls).toHaveLength(1); // 30 pages = 5 requests; only the first was sent
    const doc = await one<{ status: string }>("SELECT status FROM documents WHERE id = $1", [docId]);
    expect(doc!.status).toBe("failed");
  });

  it("maps spreadsheet ledgers deterministically and reconciles PDF vs Excel", async () => {
    setExtractionProviderFactory(() => { throw new Error("AI must not be called for spreadsheets"); });
    const ledger = await seedLedger(owner.id, [
      { number: "INV-XL-1", vendor: "Fabrikam Supplies", date: "2026-11-20", net: 1000, vat: 100, total: 1100, ccy: "EUR" },
      { number: "INV-XL-2", vendor: "Litware Inc", date: "2026-11-21", net: 50, vat: 5, total: 55, ccy: "EUR" },
    ]);
    await runStages(ledger.docId, ledger.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]);
    const rows = await query<{ invoice_number: string; source_sheet: string; source_row: number; total: string; source_kind: string }>(
      "SELECT invoice_number, source_sheet, source_row, total, source_kind FROM invoices WHERE document_id = $1 ORDER BY source_index", [ledger.docId],
    );
    expect(rows[0]).toMatchObject({ invoice_number: "INV-XL-1", source_sheet: "Ledger", source_row: 2, total: "1100.0000", source_kind: "ledger_row" });

    setExtractionProviderFactory(() => stubProvider([() => [invoice({ invoice_number: "INV-XL-1", supplier_name: "Fabrikam Supplies", invoice_date: "2026-11-20", subtotal: 1000, tax: 120, total: 1120, currency: "EUR", line_items: [] })]]));
    const pdf = await seedParsedDocument(owner.id, ["Fabrikam invoice"]);
    await runStages(pdf.docId, pdf.runId, ["AI_EXTRACTION", "FINANCIAL_VALIDATION", "CROSS_DOCUMENT_VERIFICATION"]);
    const cmp = await one<{ id: string; comparison_type: string; outcome: string; left_document_id: string }>(
      "SELECT id, comparison_type, outcome, left_document_id FROM document_comparisons WHERE right_document_id = $1", [ledger.docId],
    );
    expect(cmp).toMatchObject({ comparison_type: "pdf_spreadsheet", outcome: "mismatch", left_document_id: pdf.docId });
    const diffs = await query<{ field: string; status: string; difference: string; right_source: { sheet: string; row: number } }>(
      "SELECT field, status, difference, right_source FROM comparison_discrepancies WHERE comparison_id = $1 AND status <> 'match'", [cmp!.id],
    );
    expect(diffs).toContainEqual(expect.objectContaining({ field: "total", status: "mismatch", difference: "20.0000", right_source: { pages: [], sheet: "Ledger", row: 2 } }));
    expect(diffs).toContainEqual(expect.objectContaining({ field: "tax", status: "mismatch" }));
  });
});

describe("Gemini free-tier quota exhaustion", () => {
  it("pauses with a saved checkpoint, does not retry, and resumes only the remaining chunks", async () => {
    // Default GEMINI_MAX_PAGES_PER_REQUEST=6 -> 8 pages become chunks "1-6" and "7-8".
    const pages = Array.from({ length: 8 }, (_, i) => `page ${i + 1} invoice text`);
    const quota = new AiProviderError("quota_exhausted", "Gemini HTTP 429: free-tier quota exhausted", 41_000, 429);
    const first = stubProvider([() => [invoice({ source_pages: [1] })], () => quota]);
    setExtractionProviderFactory(() => first);
    const { docId, runId } = await seedParsedDocument(owner.id, pages);

    const err = await processStageJob(fakeJob({ documentId: docId, runId, stage: "AI_EXTRACTION", mode: "resume" })).catch((e) => e);
    expect(err).toBeInstanceOf(UnrecoverableError); // BullMQ will not retry
    expect(first.calls).toHaveLength(2);
    const doc = await one<{ status: string; error_message: string; metadata: { ai_checkpoint: { chunks: Record<string, unknown> } } }>(
      "SELECT status, error_message, metadata FROM documents WHERE id = $1", [docId],
    );
    expect(doc!.status).toBe("rate_limited");
    expect(doc!.error_message).toMatch(/free-tier quota is exhausted/);
    expect(Object.keys(doc!.metadata.ai_checkpoint.chunks)).toEqual(["1-6"]);
    const job = await one<{ status: string }>("SELECT status FROM processing_jobs WHERE run_id = $1 AND stage = 'AI_EXTRACTION'", [runId]);
    expect(job!.status).toBe("rate_limited");

    // Quota resets: a resumed run only sends the remaining chunk.
    const second = stubProvider([() => []]);
    setExtractionProviderFactory(() => second);
    const newRun = crypto.randomUUID();
    await query("UPDATE documents SET metadata = metadata || jsonb_build_object('current_run_id', $2::text) WHERE id = $1", [docId, newRun]);
    await processStageJob(fakeJob({ documentId: docId, runId: newRun, stage: "AI_EXTRACTION", mode: "resume" }));
    expect(second.calls).toHaveLength(1);
    expect(second.calls[0].map((p) => p.page_number)).toEqual([7, 8]);
    expect(await one("SELECT 1 FROM invoices WHERE document_id = $1", [docId])).toBeTruthy();
  });

  it("continues without AI when the model is not on the free-tier allowlist", async () => {
    setExtractionProviderFactory(() => { throw new AiProviderError("config", 'Model "gemini-4-argon" is not in GEMINI_FREE_TIER_MODELS'); });
    const { docId, runId } = await seedParsedDocument(owner.id, ["text"]);
    await processStageJob(fakeJob({ documentId: docId, runId, stage: "AI_EXTRACTION", mode: "resume" }));
    const job = await one<{ status: string; error_message: string }>("SELECT status, error_message FROM processing_jobs WHERE run_id = $1 AND stage = 'AI_EXTRACTION'", [runId]);
    expect(job!.status).toBe("failed");
    expect(job!.error_message).toMatch(/GEMINI_FREE_TIER_MODELS/);
    const next = await one<{ status: string }>("SELECT status FROM processing_jobs WHERE run_id = $1 AND stage = 'FINANCIAL_VALIDATION'", [runId]);
    expect(next!.status).toBe("queued"); // pipeline advanced; text remains searchable
  });
});

describe("background job failures", () => {
  it("retries transient failures, then dead-letters and fails the document on the final attempt", async () => {
    // Document engine unreachable -> EngineError (retryable)
    const { docId, runId } = await seedParsedDocument(owner.id, ["x"]);
    const { env } = await import("@/server/env");
    const original = env().DOCUMENT_ENGINE_URL;
    (env() as { DOCUMENT_ENGINE_URL: string }).DOCUMENT_ENGINE_URL = "http://127.0.0.1:9";
    try {
      const data = { documentId: docId, runId, stage: "DOCUMENT_VALIDATION" as const, mode: "resume" as const };
      const firstErr = await processStageJob(fakeJob(data, 0)).catch((e) => e);
      expect(firstErr).toBeInstanceOf(Error);
      expect(firstErr).not.toBeInstanceOf(UnrecoverableError);
      expect((await one<{ status: string; attempts: number }>("SELECT status, attempts FROM processing_jobs WHERE run_id = $1 AND stage = $2", [runId, data.stage]))).toMatchObject({ status: "queued", attempts: 1 });

      const lastErr = await processStageJob(fakeJob(data, 2)).catch((e) => e);
      expect(lastErr).toBeInstanceOf(UnrecoverableError);
      expect((await one<{ status: string }>("SELECT status FROM processing_jobs WHERE run_id = $1 AND stage = $2", [runId, data.stage]))!.status).toBe("dead_letter");
      const doc = await one<{ status: string; error_message: string }>("SELECT status, error_message FROM documents WHERE id = $1", [docId]);
      expect(doc!.status).toBe("failed");
      expect(doc!.error_message).toMatch(/DOCUMENT_VALIDATION: document engine unreachable/);
      const history = await query<{ event_type: string }>("SELECT event_type FROM processing_history WHERE document_id = $1", [docId]);
      expect(history.map((h) => h.event_type)).toEqual(expect.arrayContaining(["stage.retry", "stage.dead_letter"]));
    } finally {
      (env() as { DOCUMENT_ENGINE_URL: string }).DOCUMENT_ENGINE_URL = original;
    }
  });

  it("treats duplicate deliveries and superseded runs as idempotent no-ops", async () => {
    setExtractionProviderFactory(() => stubProvider([() => [invoice({ invoice_number: "IDEMP-1" })]]));
    const { docId, runId } = await seedParsedDocument(owner.id, ["x"]);
    const data = { documentId: docId, runId, stage: "AI_EXTRACTION" as const, mode: "resume" as const };
    await processStageJob(fakeJob(data));
    const provider = stubProvider([() => { throw new Error("must not be called again"); }]);
    setExtractionProviderFactory(() => provider);
    await processStageJob(fakeJob(data)); // same run+stage already completed
    await processStageJob(fakeJob({ ...data, runId: crypto.randomUUID() })); // not the current run
    expect(provider.calls).toHaveLength(0);
    expect((await query("SELECT 1 FROM invoices WHERE document_id = $1", [docId])).length).toBe(1);
  });
});
