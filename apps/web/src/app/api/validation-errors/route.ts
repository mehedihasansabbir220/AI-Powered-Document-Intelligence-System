import { NextResponse } from "next/server";
import { z } from "zod";
import { query } from "@/server/db";
import { parseQuery, route } from "@/server/http";
import { accessFilter } from "@/server/repos/documents";

const schema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(50),
  severity: z.enum(["error", "warning", "info"]).optional(),
  rule_code: z.string().max(60).optional(),
  resolved: z.enum(["true", "false"]).optional(),
});

export const GET = route({}, async (req, { user }) => {
  const p = parseQuery(req, schema);
  const params: unknown[] = [];
  const access = accessFilter(user, "d", 1);
  params.push(...access.params);
  const where = [access.sql];
  if (p.severity) { params.push(p.severity); where.push(`v.severity = $${params.length}`); }
  if (p.rule_code) { params.push(p.rule_code); where.push(`v.rule_code = $${params.length}`); }
  if (p.resolved) { params.push(p.resolved === "true"); where.push(`v.is_resolved = $${params.length}`); }
  const total = (await query<{ n: number }>(`SELECT count(*)::int AS n FROM validation_errors v JOIN documents d ON d.id = v.document_id WHERE ${where.join(" AND ")}`, params))[0].n;
  params.push(p.page_size, (p.page - 1) * p.page_size);
  const rows = await query(
    `SELECT v.*, i.invoice_number, i.supplier_name, d.original_filename
       FROM validation_errors v JOIN invoices i ON i.id = v.invoice_id JOIN documents d ON d.id = v.document_id
      WHERE ${where.join(" AND ")}
      ORDER BY v.is_resolved, CASE v.severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, v.created_at DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  const byRule = await query(
    `SELECT v.rule_code, v.severity, count(*)::int AS count FROM validation_errors v JOIN documents d ON d.id = v.document_id
      WHERE ${access.sql} AND NOT v.is_resolved GROUP BY v.rule_code, v.severity ORDER BY count DESC`,
    access.params,
  );
  return NextResponse.json({ data: rows, by_rule: byRule, pagination: { page: p.page, page_size: p.page_size, total, total_pages: Math.ceil(total / p.page_size) } });
});
