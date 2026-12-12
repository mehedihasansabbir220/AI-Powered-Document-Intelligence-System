import type { SessionUser } from "../auth/session";
import { query } from "../db";
import { engine } from "../engineClient";
import { accessFilter } from "../repos/documents";
import { parseNaturalQuery, type ParsedQuery } from "./nlQuery";

export interface SearchParams {
  q?: string;
  mode: "keyword" | "semantic" | "hybrid";
  supplier?: string;
  customer?: string;
  invoice_number?: string;
  date_from?: string;
  date_to?: string;
  min_total?: number;
  max_total?: number;
  currency?: string;
  status?: string;
  limit: number;
}

export interface InvoiceHit {
  invoice_id: string;
  document_id: string;
  filename: string;
  invoice_number: string | null;
  supplier_name: string | null;
  customer_name: string | null;
  invoice_date: string | null;
  total: string | null;
  currency: string | null;
  review_status: string;
  source: { pages: number[]; sheet: string | null; row: number | null };
  score: number;
  match: "keyword" | "semantic" | "filter";
}

export interface PassageHit {
  document_id: string;
  filename: string;
  page_number: number | null;
  sheet_name: string | null;
  snippet: string;
  score: number;
  match: "keyword" | "semantic";
}

/** Builds parameterized structured filters for invoices (alias i) and documents (alias d). */
function invoiceFilters(f: ParsedQuery, params: unknown[]): string[] {
  const where: string[] = [];
  const add = (sql: string, value: unknown) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (f.supplier) add("(i.supplier_normalized % lower(?) OR i.supplier_name ILIKE '%' || " + `$${params.length + 1}` + " || '%')", f.supplier);
  if (f.customer) add("i.customer_name ILIKE '%' || ? || '%'", f.customer);
  if (f.invoiceNumber) add("i.invoice_number_normalized = upper(regexp_replace(?, '[^A-Za-z0-9]', '', 'g'))", f.invoiceNumber);
  if (f.dateFrom) add("i.invoice_date >= ?::date", f.dateFrom);
  if (f.dateTo) add("i.invoice_date <= ?::date", f.dateTo);
  if (f.minTotal !== undefined) add("i.total > ?", f.minTotal);
  if (f.maxTotal !== undefined) add("i.total < ?", f.maxTotal);
  if (f.currency) add("i.currency = ?", f.currency);
  if (f.status) {
    if (["needs_review", "auto_approved", "corrected", "approved", "rejected", "pending"].includes(f.status)) add("i.review_status = ?", f.status);
    else add("d.status = ?", f.status);
  }
  return where;
}

export async function search(user: SessionUser, p: SearchParams) {
  // Natural-language interpretation; explicit parameters win over parsed ones.
  const parsed = p.q ? parseNaturalQuery(p.q) : { text: "" };
  const filters: ParsedQuery = {
    ...parsed,
    supplier: p.supplier ?? parsed.supplier,
    customer: p.customer ?? parsed.customer,
    invoiceNumber: p.invoice_number ?? parsed.invoiceNumber,
    dateFrom: p.date_from ?? parsed.dateFrom,
    dateTo: p.date_to ?? parsed.dateTo,
    minTotal: p.min_total ?? parsed.minTotal,
    maxTotal: p.max_total ?? parsed.maxTotal,
    currency: p.currency ?? parsed.currency,
    status: p.status ?? parsed.status,
  };
  const text = p.mode === "keyword" ? (p.q ?? "").trim() : parsed.text;
  const hasStructured = Object.entries(filters).some(([k, v]) => k !== "text" && v !== undefined);

  const invoices = new Map<string, InvoiceHit>();
  const passages: PassageHit[] = [];
  let semanticAvailable = true;

  // 1) Structured + keyword over invoices
  {
    const params: unknown[] = [];
    const access = accessFilter(user, "d", 1);
    params.push(...access.params);
    const where = [access.sql, ...invoiceFilters(filters, params)];
    let rank = "1.0";
    const kwText = p.mode === "keyword" ? text : hasStructured ? "" : text;
    if (kwText) {
      params.push(kwText);
      const qi = params.length;
      where.push(`(i.search_vector @@ websearch_to_tsquery('simple', $${qi}) OR i.invoice_number ILIKE '%' || $${qi} || '%' OR i.supplier_name ILIKE '%' || $${qi} || '%')`);
      rank = `ts_rank(i.search_vector, websearch_to_tsquery('simple', $${qi})) + 0.01`;
    }
    if (kwText || hasStructured) {
      params.push(p.limit);
      const rows = await query<InvoiceHit & { source_pages: number[]; source_sheet: string | null; source_row: number | null }>(
        `SELECT i.id AS invoice_id, i.document_id, d.original_filename AS filename, i.invoice_number, i.supplier_name, i.customer_name,
                i.invoice_date, i.total, i.currency, i.review_status, i.source_pages, i.source_sheet, i.source_row, ${rank} AS score
           FROM invoices i JOIN documents d ON d.id = i.document_id
          WHERE ${where.join(" AND ")} ORDER BY score DESC, i.invoice_date DESC NULLS LAST LIMIT $${params.length}`,
        params,
      );
      for (const r of rows) {
        invoices.set(r.invoice_id, { ...r, score: Number(r.score), source: { pages: r.source_pages, sheet: r.source_sheet, row: r.source_row }, match: kwText ? "keyword" : "filter" });
      }
    }
  }

  // 2) Keyword passages (page and sheet full-text)
  if (text && p.mode !== "semantic") {
    const access = accessFilter(user, "d", 2);
    const rows = await query<PassageHit>(
      `(SELECT d.id AS document_id, d.original_filename AS filename, pg.page_number, NULL::text AS sheet_name,
               ts_headline('simple', pg.text_content, websearch_to_tsquery('simple', $1), 'MaxWords=30,MinWords=10,MaxFragments=2') AS snippet,
               ts_rank(pg.search_vector, websearch_to_tsquery('simple', $1)) AS score
          FROM document_pages pg JOIN documents d ON d.id = pg.document_id
         WHERE pg.search_vector @@ websearch_to_tsquery('simple', $1) AND ${access.sql})
       UNION ALL
       (SELECT d.id, d.original_filename, NULL, s.sheet_name,
               ts_headline('simple', s.text_content, websearch_to_tsquery('simple', $1), 'MaxWords=30,MinWords=10,MaxFragments=2'),
               ts_rank(s.search_vector, websearch_to_tsquery('simple', $1))
          FROM document_sheets s JOIN documents d ON d.id = s.document_id
         WHERE s.search_vector @@ websearch_to_tsquery('simple', $1) AND ${access.sql})
       ORDER BY score DESC LIMIT 20`,
      [text, ...access.params],
    );
    passages.push(...rows.map((r) => ({ ...r, score: Number(r.score), match: "keyword" as const })));
  }

  // 3) Semantic (pgvector cosine similarity, local embedding model)
  if (text && p.mode !== "keyword") {
    try {
      const { vectors } = await engine.embed([text]);
      const params: unknown[] = [`[${vectors[0].join(",")}]`];
      const access = accessFilter(user, "d", 2);
      params.push(...access.params);
      const filterSql = invoiceFilters(filters, params);
      const restrict = filterSql.length
        ? `AND e.document_id IN (SELECT i.document_id FROM invoices i JOIN documents d ON d.id = i.document_id WHERE ${filterSql.join(" AND ")})`
        : "";
      const rows = await query<{ document_id: string; filename: string; invoice_id: string | null; page_number: number | null; sheet_name: string | null; content: string; similarity: number }>(
        `SELECT e.document_id, d.original_filename AS filename, e.invoice_id, e.page_number, e.sheet_name, e.content,
                1 - (e.embedding <=> $1::vector) AS similarity
           FROM document_embeddings e JOIN documents d ON d.id = e.document_id
          WHERE ${access.sql} ${restrict}
          ORDER BY e.embedding <=> $1::vector LIMIT 30`,
        params,
      );
      const invoiceIds = rows.filter((r) => r.invoice_id && !invoices.has(r.invoice_id)).map((r) => r.invoice_id!);
      if (invoiceIds.length) {
        const fparams: unknown[] = [invoiceIds];
        const fwhere = ["i.id = ANY($1::uuid[])", ...invoiceFilters(filters, fparams)];
        const inv = await query<InvoiceHit & { source_pages: number[]; source_sheet: string | null; source_row: number | null }>(
          `SELECT i.id AS invoice_id, i.document_id, d.original_filename AS filename, i.invoice_number, i.supplier_name, i.customer_name,
                  i.invoice_date, i.total, i.currency, i.review_status, i.source_pages, i.source_sheet, i.source_row
             FROM invoices i JOIN documents d ON d.id = i.document_id WHERE ${fwhere.join(" AND ")}`,
          fparams,
        );
        for (const r of inv) {
          const sim = rows.find((x) => x.invoice_id === r.invoice_id)!.similarity;
          invoices.set(r.invoice_id, { ...r, score: Number(sim), source: { pages: r.source_pages, sheet: r.source_sheet, row: r.source_row }, match: "semantic" });
        }
      }
      for (const r of rows.filter((x) => !x.invoice_id).slice(0, 15)) {
        passages.push({ document_id: r.document_id, filename: r.filename, page_number: r.page_number, sheet_name: r.sheet_name, snippet: r.content.slice(0, 300), score: Number(r.similarity), match: "semantic" });
      }
    } catch {
      semanticAvailable = false;
    }
  }

  return {
    interpreted: { text, filters: { ...filters, text: undefined } },
    semantic_available: semanticAvailable,
    invoices: [...invoices.values()].sort((a, b) => b.score - a.score).slice(0, p.limit),
    passages: passages.sort((a, b) => b.score - a.score).slice(0, 20),
  };
}
