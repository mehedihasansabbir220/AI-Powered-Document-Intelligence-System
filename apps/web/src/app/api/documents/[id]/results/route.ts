import { NextResponse } from "next/server";
import { query } from "@/server/db";
import { route, uuidParam } from "@/server/http";
import { accessFilter, getAccessibleDocument } from "@/server/repos/documents";
import { listInvoicesForDocument } from "@/server/repos/invoices";

export const GET = route<{ id: string }>({}, async (_req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const invoices = await listInvoicesForDocument(doc.id, user.role !== "viewer");
  // Comparisons are created automatically across documents that share invoice numbers, which may
  // belong to other users: only list those whose other document this user may also see.
  const access = accessFilter(user, "o", 2);
  const comparisons = await query(
    `SELECT c.id, c.comparison_type, c.outcome, c.discrepancy_count, c.matched_pairs, c.requires_review, c.triggered_by, c.created_at,
            CASE WHEN c.left_document_id = $1 THEN c.right_document_id ELSE c.left_document_id END AS other_document_id,
            o.original_filename AS other_filename
       FROM document_comparisons c
       JOIN documents o ON o.id = CASE WHEN c.left_document_id = $1 THEN c.right_document_id ELSE c.left_document_id END
      WHERE (c.left_document_id = $1 OR c.right_document_id = $1) AND ${access.sql} ORDER BY c.created_at DESC`,
    [doc.id, ...access.params],
  );
  return NextResponse.json({ document_id: doc.id, status: doc.status, invoices, comparisons });
});
