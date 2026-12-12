import { env } from "./env";

export class EngineError extends Error {
  constructor(message: string, public readonly status: number | null, public readonly retryable: boolean) {
    super(message);
  }
}

async function call<T>(path: string, body: unknown, timeoutMs: number): Promise<T> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const token = env().DOCUMENT_ENGINE_TOKEN;
  if (token) headers["x-engine-token"] = token;
  let res: Response;
  try {
    res = await fetch(`${env().DOCUMENT_ENGINE_URL}${path}`, { method: "POST", headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new EngineError(`document engine unreachable (${path}): ${(err as Error).message}`, null, true);
  }
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new EngineError(`document engine ${path} HTTP ${res.status}: ${detail.slice(0, 300)}`, res.status, res.status >= 500);
  }
  return (await res.json()) as T;
}

export interface EnginePage {
  page_number: number;
  status: "text_extracted" | "needs_ocr" | "ocr_completed" | "empty" | "failed";
  method: "text_layer" | "ocr" | null;
  text: string;
  char_count: number;
  width: number | null;
  height: number | null;
  ocr_confidence: number | null;
  blocks: { text: string; bbox: number[]; confidence?: number | null }[];
  tables: (string | null)[][][];
  error: string | null;
}

export interface EngineCell { ref: string; raw: unknown; normalized: string | number | null; type: "number" | "date" | "string" | "empty" }
export interface EngineSheet {
  sheet_index: number;
  sheet_name: string;
  header_row: number | null;
  columns: { index: number; letter: string; header: string; inferred_type: string }[];
  row_count: number;
  rows: { row_number: number; cells: Record<string, EngineCell> }[];
  truncated: boolean;
}

export const engine = {
  validate: (path: string) =>
    call<{ valid: boolean; detected_type: string | null; file_kind: string | null; mime_type: string | null; page_count: number | null; sheet_names: string[] | null; reason: string | null }>(
      "/validate", { path }, 60_000),
  pdfPages: (path: string, start: number, end: number) =>
    call<{ page_count: number; pages: EnginePage[]; elapsed_ms: number }>("/pdf/pages", { path, start_page: start, end_page: end, extract_tables: true }, 300_000),
  ocrPages: (path: string, kind: "pdf" | "image", pages: number[]) =>
    call<{ page_count: number; pages: EnginePage[]; elapsed_ms: number }>("/ocr/pages", { path, kind, pages }, 600_000),
  spreadsheet: (path: string) => call<{ sheets: EngineSheet[]; elapsed_ms: number }>("/spreadsheet/parse", { path }, 300_000),
  embed: (texts: string[]) => call<{ model: string; dimensions: number; vectors: number[][] }>("/embed", { texts }, 300_000),
};
