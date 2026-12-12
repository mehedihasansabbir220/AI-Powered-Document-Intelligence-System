import { NextResponse } from "next/server";
import { one, query } from "@/server/db";
import { route } from "@/server/http";
import { accessFilter } from "@/server/repos/documents";

/** All figures are computed live from the database; nothing is mocked. */
export const GET = route({}, async (_req, { user }) => {
  const access = accessFilter(user, "d", 1);
  const counts = await one(
    `SELECT count(*)::int AS total_documents,
            count(*) FILTER (WHERE status = 'completed')::int AS processed,
            count(*) FILTER (WHERE status IN ('uploaded','queued','processing'))::int AS pending,
            count(*) FILTER (WHERE status = 'failed')::int AS failed,
            count(*) FILTER (WHERE status = 'needs_review')::int AS documents_needing_review,
            count(*) FILTER (WHERE status = 'rate_limited')::int AS rate_limited,
            coalesce(sum(page_count) FILTER (WHERE file_kind IN ('pdf','image')), 0)::int AS total_pages
       FROM documents d WHERE ${access.sql}`,
    access.params,
  );
  const invoices = await one(
    `SELECT count(*)::int AS total_invoices,
            count(*) FILTER (WHERE i.review_status = 'needs_review')::int AS invoices_needing_review
       FROM invoices i JOIN documents d ON d.id = i.document_id WHERE ${access.sql} AND i.source_kind = 'document'`,
    access.params,
  );
  const totals = await query(
    `SELECT coalesce(i.currency, 'UNKNOWN') AS currency, sum(i.total)::text AS total, count(*)::int AS invoices
       FROM invoices i JOIN documents d ON d.id = i.document_id
      WHERE ${access.sql} AND i.source_kind = 'document' AND i.total IS NOT NULL AND i.review_status <> 'rejected' AND i.duplicate_of_invoice_id IS NULL
      GROUP BY 1 ORDER BY sum(i.total) DESC`,
    access.params,
  );
  const recent = await query(
    `SELECT d.id, d.original_filename, d.status, d.file_kind, d.progress_percent, d.created_at FROM documents d
      WHERE ${access.sql} ORDER BY d.created_at DESC LIMIT 8`,
    access.params,
  );
  const topErrors = await query(
    `SELECT v.rule_code, count(*)::int AS count FROM validation_errors v JOIN documents d ON d.id = v.document_id
      WHERE ${access.sql} AND NOT v.is_resolved AND v.severity = 'error' GROUP BY v.rule_code ORDER BY count DESC LIMIT 6`,
    access.params,
  );
  return NextResponse.json({ ...counts, ...invoices, totals_by_currency: totals, recent_documents: recent, top_validation_errors: topErrors });
});
