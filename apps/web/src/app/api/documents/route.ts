import { NextResponse } from "next/server";
import { z } from "zod";
import { query } from "@/server/db";
import { parseQuery, route } from "@/server/http";
import { accessFilter, presentDocument, type DocumentRecord } from "@/server/repos/documents";

const schema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(["uploaded", "queued", "processing", "completed", "needs_review", "failed", "rate_limited"]).optional(),
  kind: z.enum(["pdf", "image", "spreadsheet", "csv"]).optional(),
  q: z.string().max(200).optional(),
});

export const GET = route({}, async (req, { user }) => {
  const p = parseQuery(req, schema);
  const params: unknown[] = [];
  const where: string[] = [];
  const access = accessFilter(user, "d", params.length + 1);
  where.push(access.sql);
  params.push(...access.params);
  if (p.status) { params.push(p.status); where.push(`d.status = $${params.length}`); }
  if (p.kind) { params.push(p.kind); where.push(`d.file_kind = $${params.length}`); }
  if (p.q) { params.push(`%${p.q.replace(/[%_\\]/g, "\\$&")}%`); where.push(`d.original_filename ILIKE $${params.length}`); }
  const whereSql = where.join(" AND ");
  const total = (await query<{ n: number }>(`SELECT count(*)::int AS n FROM documents d WHERE ${whereSql}`, params))[0].n;
  params.push(p.page_size, (p.page - 1) * p.page_size);
  const rows = await query<DocumentRecord & { invoice_count: number; open_errors: number }>(
    `SELECT d.*,
            (SELECT count(*)::int FROM invoices i WHERE i.document_id = d.id) AS invoice_count,
            (SELECT count(*)::int FROM validation_errors v WHERE v.document_id = d.id AND NOT v.is_resolved AND v.severity = 'error') AS open_errors
       FROM documents d WHERE ${whereSql}
      ORDER BY d.created_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return NextResponse.json({
    data: rows.map((r) => ({ ...presentDocument(r), invoice_count: r.invoice_count, open_errors: r.open_errors })),
    pagination: { page: p.page, page_size: p.page_size, total, total_pages: Math.ceil(total / p.page_size) },
  });
});
