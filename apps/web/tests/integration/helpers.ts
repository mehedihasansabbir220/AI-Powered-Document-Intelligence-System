import type { Job } from "bullmq";
import { NextRequest } from "next/server";
import { hashPassword } from "@/server/auth/password";
import { createSession, SESSION_COOKIE } from "@/server/auth/session";
import { one, query } from "@/server/db";
import type { StageJobData } from "@/server/pipeline/stages";

export type Role = "admin" | "reviewer" | "viewer";

let verified = false;
/** Hard guard: integration tests must never touch the development database. */
async function assertTestDatabase(): Promise<void> {
  if (verified) return;
  const db = (await one<{ db: string }>("SELECT current_database() AS db"))!.db;
  if (db !== "documind_test") throw new Error(`Refusing to run integration tests against database "${db}"`);
  verified = true;
}

export async function makeUser(role: Role): Promise<{ id: string; cookie: string }> {
  await assertTestDatabase();
  const email = `${role}-${crypto.randomUUID()}@test.local`;
  const user = await one<{ id: string }>(
    "INSERT INTO users (email, display_name, password_hash, role) VALUES ($1,$2,$3,$4) RETURNING id",
    [email, `Test ${role}`, await hashPassword("correct horse battery"), role],
  );
  const { token } = await createSession(user!.id);
  return { id: user!.id, cookie: `${SESSION_COOKIE}=${token}`, ...{ email } };
}

export function req(url: string, init: { method?: string; cookie?: string; json?: unknown; body?: BodyInit; headers?: Record<string, string> } = {}): NextRequest {
  const headers: Record<string, string> = { ...(init.headers ?? {}) };
  if (init.cookie) headers.cookie = init.cookie;
  let body = init.body;
  if (init.json !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(init.json);
  }
  return new NextRequest(new URL(url, "http://localhost:3000"), { method: init.method ?? "GET", headers, body });
}

export const ctx = <P extends Record<string, string>>(params: P) => ({ params: Promise.resolve(params) });

/** Minimal BullMQ Job stand-in for invoking stage processors directly. */
export function fakeJob(data: StageJobData, attemptsMade = 0, attempts = 3): Job<StageJobData> {
  return {
    id: `${data.runId}__${data.stage}`,
    data,
    attemptsMade,
    opts: { attempts },
    updateProgress: async () => undefined,
  } as unknown as Job<StageJobData>;
}

/** Insert a document that already has parsed page text (as if DOCUMENT_PARSING ran). */
export async function seedParsedDocument(ownerId: string, pages: string[], filename = "invoice.pdf"): Promise<{ docId: string; runId: string }> {
  const runId = crypto.randomUUID();
  const doc = await one<{ id: string }>(
    `INSERT INTO documents (owner_id, original_filename, storage_key, mime_type, file_kind, size_bytes, sha256, status, page_count, metadata)
     VALUES ($1,$2,$3,'application/pdf','pdf',100,$4,'processing',$5, jsonb_build_object('current_run_id', $6::text)) RETURNING id`,
    [ownerId, filename, `test/${crypto.randomUUID()}.pdf`, crypto.randomUUID().replace(/-/g, "").padEnd(64, "0"), pages.length, runId],
  );
  for (const [i, text] of pages.entries()) {
    await query(
      `INSERT INTO document_pages (document_id, page_number, status, extraction_method, text_content, char_count)
       VALUES ($1,$2,'text_extracted','text_layer',$3,$4)`,
      [doc!.id, i + 1, text, text.length],
    );
  }
  return { docId: doc!.id, runId };
}

export async function seedLedger(ownerId: string, rows: { number: string; vendor: string; date: string; net: number; vat: number; total: number; ccy: string }[]): Promise<{ docId: string; runId: string }> {
  const runId = crypto.randomUUID();
  const doc = await one<{ id: string }>(
    `INSERT INTO documents (owner_id, original_filename, storage_key, mime_type, file_kind, size_bytes, sha256, status, page_count, metadata)
     VALUES ($1,'ledger.xlsx',$2,'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet','spreadsheet',100,$3,'processing',1,
             jsonb_build_object('current_run_id', $4::text)) RETURNING id`,
    [ownerId, `test/${crypto.randomUUID()}.xlsx`, "f".repeat(64), runId],
  );
  const headers = ["Invoice No", "Vendor", "Invoice Date", "Net", "VAT", "Total", "Currency"];
  const cell = (ref: string, raw: unknown, type: string, normalized: unknown) => ({ ref, raw, type, normalized });
  const sheetRows = rows.map((r, i) => {
    const n = i + 2;
    return {
      row_number: n,
      cells: {
        "Invoice No": cell(`A${n}`, r.number, "string", r.number),
        Vendor: cell(`B${n}`, r.vendor, "string", r.vendor),
        "Invoice Date": cell(`C${n}`, r.date, "date", r.date),
        Net: cell(`D${n}`, r.net, "number", String(r.net)),
        VAT: cell(`E${n}`, r.vat, "number", String(r.vat)),
        Total: cell(`F${n}`, r.total, "number", String(r.total)),
        Currency: cell(`G${n}`, r.ccy, "string", r.ccy),
      },
    };
  });
  await query(
    `INSERT INTO document_sheets (document_id, sheet_index, sheet_name, header_row, columns, row_count, rows, text_content)
     VALUES ($1, 0, 'Ledger', 1, $2::jsonb, $3, $4::jsonb, $5)`,
    [doc!.id, JSON.stringify(headers.map((h, i) => ({ index: i, letter: String.fromCharCode(65 + i), header: h, inferred_type: "string" }))), rows.length, JSON.stringify(sheetRows), rows.map((r) => `${r.number} ${r.vendor}`).join("\n")],
  );
  return { docId: doc!.id, runId };
}
