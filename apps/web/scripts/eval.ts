/**
 * DocuMind AI evaluation runner.
 *
 * Uploads a labeled synthetic dataset through the real HTTP API, waits for the real
 * pipeline (worker + document engine + Gemini free tier) to finish, then scores what was
 * stored in the database against the ground truth. Every number in the generated report
 * is computed here from that run — nothing is typed in by hand.
 *
 * Prerequisites: Postgres + Redis, the document engine, the worker and the web app running.
 *   pnpm eval                 # main dataset   (eval/dataset)
 *   pnpm eval -- --large      # 1,000-page PDF (eval/dataset-large)
 *   pnpm eval -- --dataset=dataset-7   # a held-out dataset from `pnpm eval:generate -- --seed 7`
 * Env: EVAL_BASE_URL (default http://localhost:3000), EVAL_TIMEOUT_MIN (default 30 / 90 for --large).
 */
import "./load-env";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import Decimal from "decimal.js";
import { hashPassword } from "../src/server/auth/password";
import { pool, query } from "../src/server/db";
import { env, repoRoot } from "../src/server/env";
import { normalizeInvoiceNumber } from "../src/server/validation/normalize";
import { deleteFile } from "../src/server/storage";

// ---------------------------------------------------------------------------
// Ground truth types
// ---------------------------------------------------------------------------
type Money = string | null;
interface TruthInvoice {
  invoice_number: string | null; invoice_date: string | null; supplier_name: string | null; customer_name: string | null;
  subtotal: Money; tax: Money; discount: Money; shipping: Money; other_charges: Money; total: Money; currency: string | null;
  line_items: { description: string; quantity: number; unit_price: string; amount: string }[];
  expected_rules: string[];
}
interface TruthDoc { file: string; kind: string; pages: number; ocr_text: string[][] | null; ocr_pages?: Record<string, string[]>; invoices: TruthInvoice[] }
interface Truth { dataset: string; seed: number; generated_on: string; documents: TruthDoc[]; comparisons: { document: string; ledger: string; expected_outcome: string; expected_discrepant_fields: string[] }[] }

const FIELDS = ["invoice_number", "invoice_date", "supplier_name", "customer_name", "subtotal", "tax", "discount", "shipping", "other_charges", "total", "currency"] as const;
type Field = (typeof FIELDS)[number];
const MONEY: Field[] = ["subtotal", "tax", "discount", "shipping", "other_charges", "total"];
const LEDGER_FIELDS: Field[] = ["invoice_number", "invoice_date", "supplier_name", "subtotal", "tax", "total", "currency"];
/** Rules the dataset plants deliberately; precision/recall is measured over these. */
const TRACKED_RULES = ["TOTAL_MISMATCH", "MISSING_INVOICE_NUMBER", "MISSING_DATE", "MISSING_CURRENCY", "MISSING_SUPPLIER", "MISSING_TOTAL", "FUTURE_DATE", "DUPLICATE_INVOICE", "POSSIBLE_DUPLICATE"];

const args = new Set(process.argv.slice(2));
const LARGE = args.has("--large");
const BASE = (process.env.EVAL_BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const TIMEOUT_MS = Number(process.env.EVAL_TIMEOUT_MIN ?? (LARGE ? 90 : 30)) * 60_000;
const EVAL_EMAIL = "eval-runner@documind.local";
const datasetArg = process.argv.slice(2).find((a) => a.startsWith("--dataset="))?.split("=")[1];
const datasetDir = path.join(repoRoot(), "eval", datasetArg ?? (LARGE ? "dataset-large" : "dataset"));
const resultsDir = path.join(repoRoot(), "eval", "results");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const norm = (s: string | null | undefined) => (s ?? "").normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
function fieldEqual(f: Field, truth: string | null, got: string | null): boolean {
  if (truth === null || truth === undefined) return got === null || got === undefined;
  if (got === null || got === undefined) return false;
  if (MONEY.includes(f)) return new Decimal(truth).eq(new Decimal(got));
  if (f === "invoice_number") return truth.replace(/\s+/g, "").toUpperCase() === got.replace(/\s+/g, "").toUpperCase();
  if (f === "currency" || f === "invoice_date") return truth === got;
  return norm(truth) === norm(got);
}
function levenshtein(a: string[] | string, b: string[] | string): number {
  const A = typeof a === "string" ? [...a] : a;
  const B = typeof b === "string" ? [...b] : b;
  let prev = Array.from({ length: B.length + 1 }, (_, j) => j);
  for (let i = 1; i <= A.length; i++) {
    const cur = [i];
    for (let j = 1; j <= B.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (A[i - 1] === B[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[B.length];
}
const ocrNorm = (s: string) => s.replace(/\s+/g, " ").trim();
const pct = (n: number, d: number) => (d === 0 ? "n/a" : `${((100 * n) / d).toFixed(1)}%`);
const ratio = (n: number, d: number) => (d === 0 ? null : n / d);
const median = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const p95 = (xs: number[]) => { if (!xs.length) return null; const s = [...xs].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.ceil(0.95 * s.length) - 1)]; };
const sec = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------
async function ensureEvalUser(): Promise<{ id: string; password: string }> {
  const password = crypto.randomBytes(18).toString("base64url");
  const [u] = await query<{ id: string }>(
    `INSERT INTO users (email, display_name, password_hash, role) VALUES ($1, 'Evaluation runner', $2, 'reviewer')
     ON CONFLICT (lower(email)) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'reviewer', is_active = true
     RETURNING id`,
    [EVAL_EMAIL, await hashPassword(password)],
  );
  return { id: u.id, password };
}

/** Previous evaluation documents would otherwise be flagged as duplicates of this run. */
async function removePreviousRun(userId: string, files: string[]): Promise<number> {
  const old = await query<{ id: string; storage_key: string }>(
    "SELECT id, storage_key FROM documents WHERE owner_id = $1 AND original_filename = ANY($2::text[])", [userId, files],
  );
  if (old.length) {
    await query("DELETE FROM documents WHERE id = ANY($1::uuid[])", [old.map((d) => d.id)]);
    for (const d of old) await deleteFile(d.storage_key).catch(() => undefined);
  }
  return old.length;
}

async function login(password: string): Promise<string> {
  const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: EVAL_EMAIL, password }) });
  if (res.status !== 200) throw new Error(`login failed: HTTP ${res.status} ${await res.text()}`);
  return res.headers.get("set-cookie")!.split(";")[0];
}

async function upload(cookie: string, file: string, runTag: string): Promise<{ id: string; ms: number }> {
  const data = fs.readFileSync(path.join(datasetDir, file));
  const fd = new FormData();
  fd.append("files", new Blob([data]), file);
  const t0 = performance.now();
  const res = await fetch(`${BASE}/api/documents/upload`, { method: "POST", headers: { cookie, "idempotency-key": `${runTag}-${file}` }, body: fd });
  const ms = performance.now() - t0;
  const body = await res.json();
  const r = body.results?.[0];
  if (res.status !== 202 || r?.status !== "accepted") throw new Error(`upload ${file}: HTTP ${res.status} ${JSON.stringify(body)}`);
  return { id: r.document_id, ms };
}

async function main() {
  const truth: Truth = JSON.parse(fs.readFileSync(path.join(datasetDir, "ground_truth.json"), "utf8"));
  const e = env();
  const user = await ensureEvalUser();
  const removed = await removePreviousRun(user.id, truth.documents.map((d) => d.file));
  const cookie = await login(user.password);
  const runTag = `eval-${Date.now()}`;
  console.log(`dataset ${truth.dataset}: ${truth.documents.length} documents; removed ${removed} document(s) from a previous run`);

  // Upload in dataset order (one request per file, so upload order == document creation order).
  const t0 = Date.now();
  const ids = new Map<string, string>();
  const uploadMs: number[] = [];
  for (const d of truth.documents) {
    const { id, ms } = await upload(cookie, d.file, runTag);
    ids.set(d.file, id);
    uploadMs.push(ms);
  }
  console.log(`uploaded ${ids.size} file(s) in ${((Date.now() - t0) / 1000).toFixed(1)} s; waiting for the pipeline...`);

  const docIds = [...ids.values()];
  let last = "";
  for (;;) {
    const rows = await query<{ status: string; n: number }>("SELECT status, count(*)::int AS n FROM documents WHERE id = ANY($1::uuid[]) GROUP BY status", [docIds]);
    const summary = rows.map((r) => `${r.status}=${r.n}`).sort().join(" ");
    if (summary !== last) { console.log(`  [${((Date.now() - t0) / 1000).toFixed(0)} s] ${summary}`); last = summary; }
    const busy = rows.filter((r) => ["uploaded", "queued", "processing"].includes(r.status)).reduce((n, r) => n + r.n, 0);
    if (!busy) break;
    if (Date.now() - t0 > TIMEOUT_MS) { console.log("timeout reached; scoring what finished"); break; }
    await sleep(3000);
  }
  const wallMs = Date.now() - t0;

  // -------------------------------------------------------------------------
  // Collect
  // -------------------------------------------------------------------------
  const docs = await query<{ id: string; original_filename: string; status: string; page_count: number | null; pages_failed: number; error_message: string | null; created_at: string; metadata: { ai_checkpoint?: { chunks: Record<string, unknown> } } }>(
    "SELECT id, original_filename, status, page_count, pages_failed, error_message, created_at, metadata FROM documents WHERE id = ANY($1::uuid[])", [docIds]);
  const jobs = await query<{ document_id: string; stage: string; status: string; attempts: number; started_at: string | null; finished_at: string | null }>(
    `SELECT j.document_id, j.stage, j.status, j.attempts, j.started_at, j.finished_at FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE j.document_id = ANY($1::uuid[]) AND j.run_id = (d.metadata->>'current_run_id')::uuid`, [docIds]);
  const invoices = await query<Record<Field, string | null> & { id: string; document_id: string; source_kind: string; extraction_model: string | null }>(
    `SELECT id, document_id, source_kind, extraction_model, ${FIELDS.join(", ")} FROM invoices WHERE document_id = ANY($1::uuid[])`, [docIds]);
  const lines = await query<{ invoice_id: string; quantity: string | null; amount: string | null }>(
    "SELECT invoice_id, quantity, amount FROM invoice_line_items WHERE invoice_id = ANY($1::uuid[])", [invoices.map((i) => i.id)]);
  const rules = await query<{ invoice_id: string; rule_code: string }>(
    "SELECT invoice_id, rule_code FROM validation_errors WHERE invoice_id = ANY($1::uuid[]) AND NOT is_resolved", [invoices.map((i) => i.id)]);
  const pages = await query<{ document_id: string; page_number: number; status: string; method: string | null; text_content: string | null }>(
    "SELECT document_id, page_number, status, extraction_method AS method, text_content FROM document_pages WHERE document_id = ANY($1::uuid[]) ORDER BY page_number", [docIds]);
  const comparisons = await query<{ left_document_id: string; right_document_id: string; outcome: string; id: string }>(
    "SELECT id, left_document_id, right_document_id, outcome FROM document_comparisons WHERE left_document_id = ANY($1::uuid[]) OR right_document_id = ANY($1::uuid[])", [docIds]);
  const discrepancies = await query<{ comparison_id: string; field: string; status: string }>(
    "SELECT comparison_id, field, status FROM comparison_discrepancies WHERE comparison_id = ANY($1::uuid[]) AND status IN ('mismatch', 'missing_left', 'missing_right')", [comparisons.map((c) => c.id)]);

  const byFile = new Map(docs.map((d) => [d.original_filename, d]));
  const fileOf = new Map(docs.map((d) => [d.id, d.original_filename]));

  // -------------------------------------------------------------------------
  // Score extraction
  // -------------------------------------------------------------------------
  const fieldStats = Object.fromEntries(FIELDS.map((f) => [f, { correct: 0, total: 0, hallucinated: 0, omitted: 0, wrong: 0 }])) as Record<Field, { correct: number; total: number; hallucinated: number; omitted: number; wrong: number }>;
  const byKind = new Map<string, { invoices: number; exact: number; fieldsCorrect: number; fields: number; found: number }>();
  let expectedInvoices = 0, matchedInvoices = 0, extractedInvoices = 0, exactInvoices = 0;
  let liExpected = 0, liMatched = 0;
  const errorsSample: string[] = [];
  const rulePairs = { tp: 0, fp: 0, fn: 0 };
  const ruleDetail = new Map<string, { tp: number; fp: number; fn: number }>();
  const untrackedRules = new Map<string, number>();

  for (const d of truth.documents) {
    const doc = byFile.get(d.file);
    const got = invoices.filter((i) => i.document_id === doc?.id);
    extractedInvoices += got.length;
    const pool = [...got];
    const kind = byKind.get(d.kind) ?? { invoices: 0, exact: 0, fieldsCorrect: 0, fields: 0, found: 0 };
    const fields = d.kind === "ledger" ? LEDGER_FIELDS : FIELDS;
    for (const t of d.invoices) {
      expectedInvoices++;
      kind.invoices++;
      let idx = t.invoice_number ? pool.findIndex((g) => normalizeInvoiceNumber(g.invoice_number) === normalizeInvoiceNumber(t.invoice_number)) : -1;
      if (idx < 0 && !t.invoice_number) idx = pool.findIndex((g) => !g.invoice_number);
      if (idx < 0 && pool.length === 1 && d.invoices.length === 1) idx = 0; // single-invoice doc whose number was misread
      const g = idx >= 0 ? pool.splice(idx, 1)[0] : null;
      if (g) { matchedInvoices++; kind.found++; }
      let allOk = !!g;
      for (const f of fields) {
        const s = fieldStats[f];
        const tv = t[f];
        const gv = g ? g[f] : null;
        s.total++;
        kind.fields++;
        const ok = !!g && fieldEqual(f, tv, gv);
        if (ok) { s.correct++; kind.fieldsCorrect++; continue; }
        allOk = false;
        if (tv === null && gv !== null) s.hallucinated++;
        else if (tv !== null && gv === null) s.omitted++;
        else s.wrong++;
        if (errorsSample.length < 60) errorsSample.push(`${d.file} ${t.invoice_number ?? "(no number)"} ${f}: expected ${JSON.stringify(tv)}, got ${g ? JSON.stringify(gv) : "(invoice not found)"}`);
      }
      if (allOk) { exactInvoices++; kind.exact++; }

      // line items: a labeled item counts as found when an extracted item has the same amount and quantity
      if (g && t.line_items.length) {
        const avail = lines.filter((l) => l.invoice_id === g.id);
        for (const li of t.line_items) {
          liExpected++;
          const k = avail.findIndex((l) => l.amount !== null && new Decimal(l.amount).eq(li.amount) && (l.quantity === null || new Decimal(l.quantity).eq(li.quantity)));
          if (k >= 0) { liMatched++; avail.splice(k, 1); }
        }
      } else liExpected += t.line_items.length;

      // validation rules (tracked set)
      const fired = new Set(g ? rules.filter((r) => r.invoice_id === g.id).map((r) => r.rule_code) : []);
      for (const r of fired) if (!TRACKED_RULES.includes(r)) untrackedRules.set(r, (untrackedRules.get(r) ?? 0) + 1);
      for (const code of TRACKED_RULES) {
        const exp = t.expected_rules.includes(code), act = fired.has(code);
        const det = ruleDetail.get(code) ?? { tp: 0, fp: 0, fn: 0 };
        if (exp && act) { rulePairs.tp++; det.tp++; }
        else if (!exp && act) { rulePairs.fp++; det.fp++; if (errorsSample.length < 60) errorsSample.push(`${d.file} ${t.invoice_number}: unexpected rule ${code}`); }
        else if (exp && !act) { rulePairs.fn++; det.fn++; if (errorsSample.length < 60) errorsSample.push(`${d.file} ${t.invoice_number}: missed rule ${code}`); }
        if (exp || act) ruleDetail.set(code, det);
      }
    }
    byKind.set(d.kind, kind);
  }

  // -------------------------------------------------------------------------
  // Score OCR, reconciliation, processing
  // -------------------------------------------------------------------------
  const ocr: { file: string; page: number; cer: number; wer: number; method: string | null }[] = [];
  for (const d of truth.documents) {
    const doc = byFile.get(d.file);
    if (!doc) continue;
    const labeled: [number, string[]][] = d.ocr_text ? d.ocr_text.map((l, i) => [i + 1, l]) : Object.entries(d.ocr_pages ?? {}).map(([k, v]) => [Number(k), v]);
    for (const [pageNo, lns] of labeled) {
      const p = pages.find((x) => x.document_id === doc.id && x.page_number === pageNo);
      const ref = ocrNorm(lns.join(" "));
      const hyp = ocrNorm(p?.text_content ?? "");
      ocr.push({ file: d.file, page: pageNo, method: p?.method ?? null, cer: levenshtein(ref, hyp) / Math.max(1, ref.length), wer: levenshtein(ref.split(" "), hyp.split(" ")) / Math.max(1, ref.split(" ").length) });
    }
  }
  const recon = truth.comparisons.map((c) => {
    const a = ids.get(c.document)!, b = ids.get(c.ledger)!;
    const cmp = comparisons.find((x) => (x.left_document_id === a && x.right_document_id === b) || (x.left_document_id === b && x.right_document_id === a));
    const fieldsGot = cmp ? [...new Set(discrepancies.filter((x) => x.comparison_id === cmp.id).map((x) => x.field))].sort() : [];
    return { ...c, outcome: cmp?.outcome ?? "(no comparison)", discrepant_fields: fieldsGot,
      correct: cmp?.outcome === c.expected_outcome && JSON.stringify(fieldsGot) === JSON.stringify([...c.expected_discrepant_fields].sort()) };
  });

  const docTimes = docs.map((d) => {
    const done = jobs.filter((j) => j.document_id === d.id && j.finished_at).map((j) => Date.parse(j.finished_at!));
    return done.length ? Math.max(...done) - Date.parse(d.created_at) : null;
  }).filter((x): x is number => x !== null);
  const stageMs = new Map<string, number[]>();
  for (const j of jobs) if (j.started_at && j.finished_at && j.status !== "skipped") {
    const arr = stageMs.get(j.stage) ?? [];
    arr.push(Date.parse(j.finished_at) - Date.parse(j.started_at));
    stageMs.set(j.stage, arr);
  }
  const totalPages = docs.reduce((n, d) => n + (d.page_count ?? 0), 0);
  const geminiRequests = docs.reduce((n, d) => n + Object.keys(d.metadata.ai_checkpoint?.chunks ?? {}).length, 0);
  const statusCount = docs.reduce<Record<string, number>>((m, d) => ({ ...m, [d.status]: (m[d.status] ?? 0) + 1 }), {});
  const succeeded = docs.filter((d) => ["completed", "needs_review"].includes(d.status)).length;
  const retried = jobs.filter((j) => j.attempts > 1).length;
  const failedJobs = jobs.filter((j) => ["failed", "dead_letter"].includes(j.status));
  const ocrPageCount = pages.filter((p) => p.method === "ocr").length;
  const fieldsTotal = Object.values(fieldStats).reduce((n, s) => n + s.total, 0);
  const fieldsCorrect = Object.values(fieldStats).reduce((n, s) => n + s.correct, 0);
  const hallucinated = Object.values(fieldStats).reduce((n, s) => n + s.hallucinated, 0);
  const nullLabeled = truth.documents.flatMap((d) => d.invoices.flatMap((t) => (d.kind === "ledger" ? LEDGER_FIELDS : FIELDS).filter((f) => t[f] === null))).length;
  const meanOcr = (k: "cer" | "wer") => (ocr.length ? ocr.reduce((n, o) => n + o[k], 0) / ocr.length : null);

  const environment = {
    date: new Date().toISOString(),
    machine: `${execSync("sysctl -n machdep.cpu.brand_string").toString().trim()}, ${os.cpus().length} cores, ${Math.round(os.totalmem() / 2 ** 30)} GB RAM`,
    os: `${os.type()} ${os.release()}`, node: process.version,
    model: e.GEMINI_MODEL, free_tier_only: e.GEMINI_FREE_TIER_ONLY, min_interval_ms: e.GEMINI_MIN_INTERVAL_MS,
    pages_per_request: e.GEMINI_MAX_PAGES_PER_REQUEST, worker_concurrency: e.WORKER_CONCURRENCY, page_batch_size: e.PAGE_BATCH_SIZE,
    ocr: "PaddleOCR 3.3.3 (PP-OCRv5 mobile det/rec, CPU)", embeddings: "BAAI/bge-small-en-v1.5 (local, fastembed)",
  };
  const result = {
    dataset: { name: truth.dataset, seed: truth.seed, documents: truth.documents.length, pages: totalPages, labeled_invoices: expectedInvoices },
    environment,
    processing: { wall_clock_ms: wallMs, statuses: statusCount, success_rate: ratio(succeeded, docs.length), pages_per_minute: totalPages / (wallMs / 60000),
      doc_ms_median: median(docTimes), doc_ms_p95: p95(docTimes), stage_ms_median: Object.fromEntries([...stageMs].map(([k, v]) => [k, median(v)])),
      gemini_requests: geminiRequests, ocr_pages: ocrPageCount, retried_jobs: retried, failed_jobs: failedJobs.map((j) => ({ file: fileOf.get(j.document_id), stage: j.stage, status: j.status })),
      upload_ms_median: median(uploadMs) },
    extraction: { invoice_recall: ratio(matchedInvoices, expectedInvoices), invoice_precision: ratio(matchedInvoices, extractedInvoices), extracted: extractedInvoices,
      field_accuracy: ratio(fieldsCorrect, fieldsTotal), exact_match_rate: ratio(exactInvoices, expectedInvoices), hallucinated_values: hallucinated, null_labeled_fields: nullLabeled,
      fields: fieldStats, by_kind: Object.fromEntries(byKind), line_item_recall: ratio(liMatched, liExpected) },
    validation: { ...rulePairs, precision: ratio(rulePairs.tp, rulePairs.tp + rulePairs.fp), recall: ratio(rulePairs.tp, rulePairs.tp + rulePairs.fn), by_rule: Object.fromEntries(ruleDetail), untracked_rules_fired: Object.fromEntries(untrackedRules) },
    reconciliation: { correct: recon.filter((r) => r.correct).length, total: recon.length, pairs: recon },
    ocr: { pages: ocr.length, mean_cer: meanOcr("cer"), mean_wer: meanOcr("wer"), worst: [...ocr].sort((a, b) => b.cer - a.cer).slice(0, 5) },
    errors: errorsSample,
  };

  fs.mkdirSync(resultsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const jsonPath = path.join(resultsDir, `${truth.dataset}-${stamp}.json`);
  fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2));
  const mdPath = path.join(resultsDir, `${truth.dataset}-${stamp}.md`);
  fs.writeFileSync(mdPath, renderMarkdown(result));
  console.log(fs.readFileSync(mdPath, "utf8"));
  console.log(`\nwrote ${path.relative(repoRoot(), jsonPath)} and ${path.relative(repoRoot(), mdPath)}`);
  await pool().end();
}

type Result = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
function renderMarkdown(r: Result): string {
  const x = r.extraction, p = r.processing, v = r.validation, o = r.ocr, env = r.environment;
  const rows: string[] = [];
  rows.push(`## Run: ${r.dataset.name} dataset (${env.date.slice(0, 16).replace("T", " ")} UTC)`);
  rows.push("");
  rows.push(`${r.dataset.documents} documents, ${r.dataset.pages} pages, ${r.dataset.labeled_invoices} labeled invoices (seed ${r.dataset.seed}). ` +
    `Model \`${env.model}\` (free tier only: ${env.free_tier_only}). ${env.machine}; ${env.os}; Node ${env.node}.`);
  rows.push("");
  rows.push("| Metric | Result |", "|---|---|");
  rows.push(`| Documents processed successfully | ${pct(p.success_rate * r.dataset.documents, r.dataset.documents)} (${Object.entries(p.statuses).map(([k, n]) => `${k}: ${n}`).join(", ")}) |`);
  rows.push(`| Invoices found (recall / precision) | ${pct(x.invoice_recall * r.dataset.labeled_invoices, r.dataset.labeled_invoices)} / ${x.invoice_precision === null ? "n/a" : (100 * x.invoice_precision).toFixed(1) + "%"} (${x.extracted} extracted) |`);
  rows.push(`| Field-level accuracy | ${(100 * x.field_accuracy).toFixed(1)}% |`);
  rows.push(`| Invoices with every field correct | ${(100 * x.exact_match_rate).toFixed(1)}% |`);
  rows.push(`| Invented values (label is null, value returned) | ${x.hallucinated_values} of ${x.null_labeled_fields} null-labeled fields |`);
  rows.push(`| Line items found (amount + quantity) | ${x.line_item_recall === null ? "n/a" : (100 * x.line_item_recall).toFixed(1) + "%"} |`);
  rows.push(`| Validation rules (precision / recall) | ${v.precision === null ? "n/a" : (100 * v.precision).toFixed(1) + "%"} / ${v.recall === null ? "n/a" : (100 * v.recall).toFixed(1) + "%"} (TP ${v.tp}, FP ${v.fp}, FN ${v.fn}) |`);
  if (r.reconciliation.total) rows.push(`| Ledger reconciliation verdicts correct | ${r.reconciliation.correct} / ${r.reconciliation.total} |`);
  if (o.pages) rows.push(`| OCR character / word error rate | ${(100 * o.mean_cer).toFixed(2)}% / ${(100 * o.mean_wer).toFixed(2)}% (${o.pages} pages) |`);
  rows.push(`| Wall-clock time, whole batch | ${sec(p.wall_clock_ms)} (${p.pages_per_minute.toFixed(1)} pages/min) |`);
  rows.push(`| Per document, upload to done (median / p95) | ${sec(p.doc_ms_median)} / ${sec(p.doc_ms_p95)} |`);
  rows.push(`| Upload API response (median) | ${p.upload_ms_median.toFixed(0)} ms |`);
  rows.push(`| Gemini requests / OCR pages | ${p.gemini_requests} / ${p.ocr_pages} |`);
  rows.push(`| Retried jobs / failed stages | ${p.retried_jobs} / ${p.failed_jobs.length} |`);
  rows.push("");
  rows.push("**Per field**", "", "| Field | Accuracy | Wrong | Omitted | Invented |", "|---|---|---|---|---|");
  for (const [f, s] of Object.entries<Result>(x.fields)) rows.push(`| ${f} | ${pct(s.correct, s.total)} | ${s.wrong} | ${s.omitted} | ${s.hallucinated} |`);
  rows.push("", "**By document type**", "", "| Type | Invoices | Found | Field accuracy | All fields correct |", "|---|---|---|---|---|");
  for (const [k, s] of Object.entries<Result>(x.by_kind)) rows.push(`| ${k} | ${s.invoices} | ${s.found} | ${pct(s.fieldsCorrect, s.fields)} | ${s.exact} |`);
  if (Object.keys(v.by_rule).length) {
    rows.push("", "**Validation rules**", "", "| Rule | TP | FP | FN |", "|---|---|---|---|");
    for (const [k, s] of Object.entries<Result>(v.by_rule)) rows.push(`| ${k} | ${s.tp} | ${s.fp} | ${s.fn} |`);
    if (Object.keys(v.untracked_rules_fired).length) rows.push("", `Other rules raised (not labeled, not scored): ${Object.entries(v.untracked_rules_fired).map(([k, n]) => `${k} ×${n}`).join(", ")}.`);
  }
  rows.push("", "**Median stage time**", "", "| Stage | Median |", "|---|---|");
  for (const [k, ms] of Object.entries<number | null>(p.stage_ms_median)) rows.push(`| ${k} | ${sec(ms)} |`);
  if (r.reconciliation.total) {
    rows.push("", "**Ledger reconciliation**", "", "| Document | Expected | Got | Discrepant fields | Correct |", "|---|---|---|---|---|");
    for (const c of r.reconciliation.pairs) rows.push(`| ${c.document} | ${c.expected_outcome} | ${c.outcome} | ${c.discrepant_fields.join(", ") || "-"} | ${c.correct ? "yes" : "no"} |`);
  }
  if (o.pages) {
    rows.push("", "**Highest OCR error pages**", "", "| File | Page | CER | WER |", "|---|---|---|---|");
    for (const w of o.worst) rows.push(`| ${w.file} | ${w.page} | ${(100 * w.cer).toFixed(2)}% | ${(100 * w.wer).toFixed(2)}% |`);
  }
  if (r.errors.length) rows.push("", "**Every error found (up to 60)**", "", ...r.errors.map((e: string) => `- ${e}`));
  if (p.failed_jobs.length) rows.push("", "**Failed stages**", "", ...p.failed_jobs.map((j: Result) => `- ${j.file}: ${j.stage} (${j.status})`));
  return rows.join("\n") + "\n";
}

main().catch(async (err) => {
  console.error(err);
  await pool().end().catch(() => undefined);
  process.exit(1);
});
