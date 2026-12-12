import fs from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as login } from "@/app/api/auth/login/route";
import { GET as getDocument } from "@/app/api/documents/[id]/route";
import { POST as reprocess } from "@/app/api/documents/[id]/reprocess/route";
import { GET as getStatus } from "@/app/api/documents/[id]/status/route";
import { GET as getFile } from "@/app/api/documents/[id]/file/route";
import { GET as getPages } from "@/app/api/documents/[id]/pages/route";
import { GET as getResults } from "@/app/api/documents/[id]/results/route";
import { GET as listDocuments } from "@/app/api/documents/route";
import { POST as upload } from "@/app/api/documents/upload/route";
import { GET as getInvoice, PATCH as patchInvoice } from "@/app/api/invoices/[id]/route";
import { GET as search } from "@/app/api/search/route";
import { POST as compare } from "@/app/api/verification/compare/route";
import { GET as dashboard } from "@/app/api/dashboard/route";
import { one, pool, query } from "@/server/db";
import { setExtractionProviderFactory } from "@/server/pipeline/processors";
import { revalidateInvoice } from "@/server/validation/service";
import { processStageJob } from "@/server/pipeline/runner";
import { pipelineQueue } from "@/server/queue";
import { redis } from "@/server/redis";
import { resolveStoragePath } from "@/server/storage";
import { ctx, fakeJob, makeUser, req, seedLedger, seedParsedDocument } from "./helpers";

let admin: { id: string; cookie: string };
let reviewer: { id: string; cookie: string };
let viewer: { id: string; cookie: string };

const PDF_BYTES = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n");
const form = (files: { name: string; data: Buffer; type?: string }[]) => {
  const fd = new FormData();
  for (const f of files) fd.append("files", new Blob([f.data], { type: f.type ?? "application/octet-stream" }), f.name);
  return fd;
};

beforeAll(async () => {
  admin = await makeUser("admin");
  reviewer = await makeUser("reviewer");
  viewer = await makeUser("viewer");
});
afterAll(async () => {
  setExtractionProviderFactory(null);
  await pipelineQueue().obliterate({ force: true }).catch(() => undefined);
  await pipelineQueue().close();
  redis().disconnect();
  await pool().end();
});

describe("authentication and authorization", () => {
  it("rejects unauthenticated requests and bad credentials", async () => {
    expect((await listDocuments(req("/api/documents"), ctx({}))).status).toBe(401);
    const bad = await login(req("/api/auth/login", { method: "POST", json: { email: "nobody@test.local", password: "x" } }));
    expect(bad.status).toBe(401);
    const invalid = await login(req("/api/auth/login", { method: "POST", json: { email: "not-an-email" } }));
    expect(invalid.status).toBe(400);
  });

  it("issues an httpOnly session cookie on valid login", async () => {
    const email = (await one<{ email: string }>("SELECT email FROM users WHERE id = $1", [reviewer.id]))!.email;
    const res = await login(req("/api/auth/login", { method: "POST", json: { email, password: "correct horse battery" } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/documind_session=.+HttpOnly/i);
  });

  it("forbids viewers from uploading or correcting", async () => {
    const res = await upload(req("/api/documents/upload", { method: "POST", cookie: viewer.cookie, body: form([{ name: "a.pdf", data: PDF_BYTES }]) }), ctx({}));
    expect(res.status).toBe(403);
  });
});

describe("uploads", () => {
  it("accepts valid files quickly, stores them privately and enqueues processing", async () => {
    const res = await upload(
      req("/api/documents/upload", { method: "POST", cookie: reviewer.cookie, body: form([{ name: "../../etc/evil invoice.pdf", data: PDF_BYTES }]), headers: { "idempotency-key": "k-1" } }),
      ctx({}),
    );
    expect(res.status).toBe(202);
    const body = await res.json();
    const result = body.results[0];
    expect(result.status).toBe("accepted");
    const doc = await one<{ original_filename: string; storage_key: string; status: string; file_kind: string }>(
      "SELECT original_filename, storage_key, status, file_kind FROM documents WHERE id = $1", [result.document_id],
    );
    expect(doc!.original_filename).toBe("evil invoice.pdf"); // directories stripped
    expect(doc!.storage_key).toMatch(/^\d{4}\/\d{2}\/[0-9a-f-]{36}\.pdf$/); // server-generated key
    expect(doc!.status).toBe("queued");
    expect(fs.statSync(resolveStoragePath(doc!.storage_key)).mode & 0o777).toBe(0o600);
    const stages = await query<{ stage: string; status: string }>("SELECT stage, status FROM processing_jobs WHERE document_id = $1 ORDER BY created_at", [result.document_id]);
    expect(stages).toEqual([{ stage: "DOCUMENT_UPLOAD", status: "completed" }, { stage: "DOCUMENT_VALIDATION", status: "queued" }]);
    expect(await pipelineQueue().getJob(`${result.run_id}__DOCUMENT_VALIDATION`)).toBeTruthy();

    // Same Idempotency-Key -> no second document
    const again = await upload(
      req("/api/documents/upload", { method: "POST", cookie: reviewer.cookie, body: form([{ name: "evil invoice.pdf", data: PDF_BYTES }]), headers: { "idempotency-key": "k-1" } }),
      ctx({}),
    );
    expect((await again.json()).results[0]).toMatchObject({ status: "duplicate", document_id: result.document_id });
  });

  it("rejects files whose content does not match their extension, and unsupported types", async () => {
    const res = await upload(
      req("/api/documents/upload", {
        method: "POST", cookie: reviewer.cookie,
        body: form([{ name: "fake.pdf", data: Buffer.from("MZ\x90\x00 this is an executable") }, { name: "script.exe", data: PDF_BYTES }, { name: "empty.csv", data: Buffer.alloc(0) }]),
      }),
      ctx({}),
    );
    expect(res.status).toBe(400);
    const results = (await res.json()).results;
    expect(results.map((r: { status: string }) => r.status)).toEqual(["rejected", "rejected", "rejected"]);
    expect(results[0].error).toMatch(/signature/);
  });
});

describe("document access and status", () => {
  it("restricts viewers to their own documents", async () => {
    const { docId } = await seedParsedDocument(admin.id, ["private"]);
    expect((await getDocument(req(`/api/documents/${docId}`, { cookie: viewer.cookie }), ctx({ id: docId }))).status).toBe(404);
    expect((await getFile(req(`/api/documents/${docId}/file`, { cookie: viewer.cookie }), ctx({ id: docId }))).status).toBe(404);
    expect((await getDocument(req(`/api/documents/${docId}`, { cookie: reviewer.cookie }), ctx({ id: docId }))).status).toBe(200);
    const list = await (await listDocuments(req("/api/documents", { cookie: viewer.cookie }), ctx({}))).json();
    expect(list.data.every((d: { owner_id: string }) => d.owner_id === viewer.id)).toBe(true);
    expect((await getDocument(req("/api/documents/not-a-uuid", { cookie: admin.cookie }), ctx({ id: "not-a-uuid" }))).status).toBe(404);
  });

  it("reports status, never exposes storage paths, and blocks concurrent reprocessing", async () => {
    const { docId } = await seedParsedDocument(admin.id, ["x"]);
    const detail = await (await getDocument(req(`/api/documents/${docId}`, { cookie: admin.cookie }), ctx({ id: docId }))).json();
    expect(detail.document.storage_key).toBeUndefined();
    const status = await (await getStatus(req(`/api/documents/${docId}/status`, { cookie: admin.cookie }), ctx({ id: docId }))).json();
    expect(status).toMatchObject({ document_id: docId, status: "processing" });
    const busy = await reprocess(req(`/api/documents/${docId}/reprocess`, { method: "POST", cookie: admin.cookie, json: { mode: "resume" } }), ctx({ id: docId }));
    expect(busy.status).toBe(409);
    await query("UPDATE documents SET status = 'rate_limited' WHERE id = $1", [docId]);
    const ok = await reprocess(req(`/api/documents/${docId}/reprocess`, { method: "POST", cookie: admin.cookie, json: { mode: "resume" } }), ctx({ id: docId }));
    expect(ok.status).toBe(202);
    const badJson = await reprocess(req(`/api/documents/${docId}/reprocess`, { method: "POST", cookie: admin.cookie, body: "{nope", headers: { "content-type": "application/json" } }), ctx({ id: docId }));
    expect(badJson.status).toBe(400);
  });
});

describe("document content preview", () => {
  it("returns sheet rows with cells and original row numbers, and page text for PDFs", async () => {
    const ledger = await seedLedger(admin.id, [
      { number: "PV-1", vendor: "Acme", date: "2026-01-02", net: 10, vat: 1, total: 11, ccy: "USD" },
      { number: "PV-2", vendor: "Beta", date: "2026-01-03", net: 20, vat: 2, total: 22, ccy: "USD" },
    ]);
    const sheets = await (await getPages(req(`/api/documents/${ledger.docId}/pages`, { cookie: admin.cookie }), ctx({ id: ledger.docId }))).json();
    expect(sheets.kind).toBe("sheets");
    const rows = sheets.sheets[0].rows;
    expect(rows.map((r: { row_number: number }) => r.row_number)).toEqual([2, 3]);
    expect(rows[0].cells["Invoice No"]).toMatchObject({ raw: "PV-1", ref: "A2" });

    const pdf = await seedParsedDocument(admin.id, ["page one text", "page two text"]);
    const pages = await (await getPages(req(`/api/documents/${pdf.docId}/pages?from=2&limit=1`, { cookie: admin.cookie }), ctx({ id: pdf.docId }))).json();
    expect(pages).toMatchObject({ kind: "pages", page_count: 2 });
    expect(pages.pages).toEqual([expect.objectContaining({ page_number: 2, text_content: "page two text" })]);
  });
});

describe("manual corrections", () => {
  async function extractedInvoice(total: number) {
    setExtractionProviderFactory(() => ({
      name: "stub", model: "stub",
      extractInvoices: async () => ({
        result: { invoices: [{
          invoice_number: `CORR-${crypto.randomUUID().slice(0, 8)}`, invoice_date: "2026-11-01", supplier_name: "Acme Corp", customer_name: null,
          subtotal: 100, tax: 10, discount: null, shipping: null, other_charges: null, total, currency: "USD",
          line_items: [], source_pages: [1], evidence: [], missing_fields: ["customer_name"], uncertain_fields: [], conflicts: [],
        }] },
        rawResponse: {}, model: "stub", promptVersion: "t", attempts: 1,
      }),
    }));
    const { docId, runId } = await seedParsedDocument(admin.id, ["x"]);
    for (const stage of ["AI_EXTRACTION", "FINANCIAL_VALIDATION"] as const) await processStageJob(fakeJob({ documentId: docId, runId, stage, mode: "resume" }));
    return (await one<{ id: string; updated_at: string }>("SELECT id, updated_at FROM invoices WHERE document_id = $1", [docId]))!;
  }

  it("records field corrections, re-validates and audits", async () => {
    const inv = await extractedInvoice(999); // wrong total -> TOTAL_MISMATCH
    const before = await (await getInvoice(req(`/api/invoices/${inv.id}`, { cookie: reviewer.cookie }), ctx({ id: inv.id }))).json();
    expect(before.invoice.validation_errors.map((e: { rule_code: string }) => e.rule_code)).toContain("TOTAL_MISMATCH");

    const res = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { total: "110.00", reason: "OCR misread" } }), ctx({ id: inv.id }));
    expect(res.status).toBe(200);
    const after = (await res.json()).invoice;
    expect(after.total).toBe("110.0000");
    expect(after.review_status).toBe("corrected");
    expect(after.validation_errors.filter((e: { is_resolved: boolean }) => !e.is_resolved).map((e: { rule_code: string }) => e.rule_code)).not.toContain("TOTAL_MISMATCH");
    expect(after.corrections[0]).toMatchObject({ field: "total", old_value: "999.0000", new_value: "110.00", reason: "OCR misread" });
    expect(await one("SELECT 1 FROM processing_history WHERE invoice_id = $1 AND event_type = 'invoice.corrected'", [inv.id])).toBeTruthy();
  });

  it("validates input, enforces optimistic concurrency and blocks approval with open errors", async () => {
    const inv = await extractedInvoice(999);
    const bad = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { total: "abc", currency: "dollars" } }), ctx({ id: inv.id }));
    expect(bad.status).toBe(400);
    const unknown = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { raw_extraction: {} } }), ctx({ id: inv.id }));
    expect(unknown.status).toBe(400);
    const stale = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { total: "110", expected_updated_at: "2000-01-01T00:00:00Z" } }), ctx({ id: inv.id }));
    expect(stale.status).toBe(409);
    const approve = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { review_status: "approved" } }), ctx({ id: inv.id }));
    expect(approve.status).toBe(422);
    const viewerPatch = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: viewer.cookie, json: { total: "1" } }), ctx({ id: inv.id }));
    expect(viewerPatch.status).toBe(403);
  });

  it("does not report a conflict after a refused approval or a background re-check", async () => {
    const inv = await extractedInvoice(999);
    const version = async () => (await (await getInvoice(req(`/api/invoices/${inv.id}`, { cookie: reviewer.cookie }), ctx({ id: inv.id }))).json()).invoice.updated_at;
    // A re-check that changes nothing must not change the version.
    const before = await version();
    await revalidateInvoice(inv.id);
    expect(await version()).toBe(before);
    // Approval refused (422) after saving: with the reloaded version the next save succeeds.
    const refused = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { review_status: "approved", expected_updated_at: before } }), ctx({ id: inv.id }));
    expect(refused.status).toBe(422);
    const retry = await patchInvoice(req(`/api/invoices/${inv.id}`, { method: "PATCH", cookie: reviewer.cookie, json: { review_status: "approved", reason: "checked with supplier", expected_updated_at: await version() } }), ctx({ id: inv.id }));
    expect(retry.status).toBe(200);
  });

  it("hides raw model output from viewers", async () => {
    const own = await seedParsedDocument(viewer.id, ["x"]);
    setExtractionProviderFactory(() => ({
      name: "stub", model: "stub",
      extractInvoices: async () => ({ result: { invoices: [{ invoice_number: "V-1", invoice_date: null, supplier_name: null, customer_name: null, subtotal: null, tax: null, discount: null, shipping: null, other_charges: null, total: 5, currency: null, line_items: [], source_pages: [1], evidence: [], missing_fields: [], uncertain_fields: [], conflicts: [] }] }, rawResponse: { secret: "doc text" }, model: "stub", promptVersion: "t", attempts: 1 }),
    }));
    await processStageJob(fakeJob({ documentId: own.docId, runId: own.runId, stage: "AI_EXTRACTION", mode: "resume" }));
    const id = (await one<{ id: string }>("SELECT id FROM invoices WHERE document_id = $1", [own.docId]))!.id;
    const asViewer = await (await getInvoice(req(`/api/invoices/${id}`, { cookie: viewer.cookie }), ctx({ id }))).json();
    expect(asViewer.invoice.raw_extraction).toBeUndefined();
    const asAdmin = await (await getInvoice(req(`/api/invoices/${id}`, { cookie: admin.cookie }), ctx({ id }))).json();
    expect(asAdmin.invoice.raw_extraction).toBeTruthy();
  });
});

describe("verification and search APIs", () => {
  it("compares a PDF against a ledger on demand", async () => {
    const ledger = await seedLedger(admin.id, [{ number: "API-CMP-1", vendor: "Globex", date: "2026-10-01", net: 200, vat: 20, total: 220, ccy: "USD" }]);
    setExtractionProviderFactory(() => ({
      name: "stub", model: "stub",
      extractInvoices: async () => ({ result: { invoices: [{ invoice_number: "API-CMP-1", invoice_date: "2026-10-01", supplier_name: "Globex Corporation", customer_name: null, subtotal: 200, tax: 20, discount: null, shipping: null, other_charges: null, total: 220, currency: "USD", line_items: [], source_pages: [1], evidence: [], missing_fields: [], uncertain_fields: [], conflicts: [] }] }, rawResponse: {}, model: "stub", promptVersion: "t", attempts: 1 }),
    }));
    const pdf = await seedParsedDocument(admin.id, ["Globex invoice API-CMP-1"]);
    for (const [d, stages] of [[ledger, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]], [pdf, ["AI_EXTRACTION", "FINANCIAL_VALIDATION"]]] as const) {
      for (const stage of stages) await processStageJob(fakeJob({ documentId: d.docId, runId: d.runId, stage, mode: "resume" }));
    }
    await query("UPDATE documents SET status = 'completed' WHERE id = ANY($1::uuid[])", [[ledger.docId, pdf.docId]]);

    const res = await compare(req("/api/verification/compare", { method: "POST", cookie: reviewer.cookie, json: { left_document_id: ledger.docId, right_document_id: pdf.docId } }), ctx({}));
    expect(res.status).toBe(201);
    const { comparison } = await res.json();
    // spreadsheet is always placed on the right
    expect(comparison).toMatchObject({ comparison_type: "pdf_spreadsheet", outcome: "match", left_document_id: pdf.docId, right_document_id: ledger.docId });

    const same = await compare(req("/api/verification/compare", { method: "POST", cookie: reviewer.cookie, json: { left_document_id: pdf.docId, right_document_id: pdf.docId } }), ctx({}));
    expect(same.status).toBe(400);
  });

  it("searches by keyword and natural-language filters with source references", async () => {
    const byKeyword = await (await search(req("/api/search?q=Globex&mode=keyword", { cookie: admin.cookie }), ctx({}))).json();
    expect(byKeyword.invoices.some((i: { supplier_name: string }) => /Globex/.test(i.supplier_name))).toBe(true);

    const nl = await (await search(req(`/api/search?q=${encodeURIComponent("invoices from Globex above 210 dollars")}`, { cookie: admin.cookie }), ctx({}))).json();
    expect(nl.interpreted.filters).toMatchObject({ supplier: "Globex", minTotal: 210, currency: "USD" });
    expect(nl.invoices.length).toBeGreaterThan(0);
    for (const hit of nl.invoices) {
      expect(Number(hit.total)).toBeGreaterThan(210);
      expect(hit.source).toBeDefined();
      expect(hit.document_id).toBeTruthy();
    }
    const none = await (await search(req(`/api/search?q=${encodeURIComponent("invoices from Globex above 100000 dollars")}`, { cookie: admin.cookie }), ctx({}))).json();
    expect(none.invoices).toHaveLength(0);

    // Viewers never see other users' invoices in search results
    const asViewer = await (await search(req("/api/search?q=Globex&mode=keyword", { cookie: viewer.cookie }), ctx({}))).json();
    expect(asViewer.invoices).toHaveLength(0);
  });

  it("never reveals another user's document through an automatic comparison", async () => {
    const stub = () => setExtractionProviderFactory(() => ({
      name: "stub", model: "stub",
      extractInvoices: async () => ({ result: { invoices: [{ invoice_number: "LEAK-1", invoice_date: "2026-10-02", supplier_name: "Initech", customer_name: null, subtotal: 10, tax: 1, discount: null, shipping: null, other_charges: null, total: 11, currency: "USD", line_items: [], source_pages: [1], evidence: [], missing_fields: [], uncertain_fields: [], conflicts: [] }] }, rawResponse: {}, model: "stub", promptVersion: "t", attempts: 1 }),
    }));
    stub();
    const theirs = await seedParsedDocument(admin.id, ["x"]);
    await query("UPDATE documents SET original_filename = 'admin-confidential.pdf' WHERE id = $1", [theirs.docId]);
    const mine = await seedParsedDocument(viewer.id, ["x"]);
    for (const d of [theirs, mine]) for (const stage of ["AI_EXTRACTION", "FINANCIAL_VALIDATION", "CROSS_DOCUMENT_VERIFICATION"] as const) await processStageJob(fakeJob({ documentId: d.docId, runId: d.runId, stage, mode: "resume" }));
    expect(await one("SELECT 1 FROM document_comparisons WHERE $1 IN (left_document_id, right_document_id)", [mine.docId])).toBeTruthy();

    const asViewer = await (await getResults(req(`/api/documents/${mine.docId}/results`, { cookie: viewer.cookie }), ctx({ id: mine.docId }))).json();
    expect(asViewer.comparisons).toEqual([]);
    expect(JSON.stringify(asViewer)).not.toContain("admin-confidential");
    const asReviewer = await (await getResults(req(`/api/documents/${mine.docId}/results`, { cookie: reviewer.cookie }), ctx({ id: mine.docId }))).json();
    expect(asReviewer.comparisons[0].other_filename).toBe("admin-confidential.pdf");
  });

  it("serves live dashboard figures (no mock data)", async () => {
    const d = await (await dashboard(req("/api/dashboard", { cookie: admin.cookie }), ctx({}))).json();
    const actual = await one<{ n: number }>("SELECT count(*)::int AS n FROM documents");
    expect(d.total_documents).toBe(actual!.n);
  });
});
