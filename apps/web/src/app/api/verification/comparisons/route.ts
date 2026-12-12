import { NextResponse } from "next/server";
import { query } from "@/server/db";
import { route } from "@/server/http";
import { accessFilter } from "@/server/repos/documents";

export const GET = route({}, async (_req, { user }) => {
  const access = accessFilter(user, "l", 1);
  const accessR = access.params.length ? `r.owner_id = $1` : "TRUE";
  const rows = await query(
    `SELECT c.id, c.comparison_type, c.outcome, c.matched_pairs, c.discrepancy_count, c.unmatched_left, c.unmatched_right,
            c.requires_review, c.triggered_by, c.created_at, l.id AS left_document_id, l.original_filename AS left_filename,
            r.id AS right_document_id, r.original_filename AS right_filename
       FROM document_comparisons c JOIN documents l ON l.id = c.left_document_id JOIN documents r ON r.id = c.right_document_id
      WHERE ${access.sql} AND ${accessR} ORDER BY c.created_at DESC LIMIT 100`,
    access.params,
  );
  return NextResponse.json({ data: rows });
});
