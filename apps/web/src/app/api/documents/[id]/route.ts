import { NextResponse } from "next/server";
import { query } from "@/server/db";
import { route, uuidParam } from "@/server/http";
import { getAccessibleDocument, presentDocument } from "@/server/repos/documents";

export const GET = route<{ id: string }>({}, async (_req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const history = await query(
    `SELECT h.event_type, h.stage, h.message, h.details, h.created_at, u.display_name AS actor
       FROM processing_history h LEFT JOIN users u ON u.id = h.actor_id
      WHERE h.document_id = $1 ORDER BY h.created_at DESC LIMIT 100`,
    [doc.id],
  );
  const pageStats = await query(
    `SELECT status, extraction_method, count(*)::int AS pages, avg(ocr_confidence)::numeric(5,4) AS avg_ocr_confidence
       FROM document_pages WHERE document_id = $1 GROUP BY status, extraction_method ORDER BY status`,
    [doc.id],
  );
  const sheets = await query(
    `SELECT sheet_index, sheet_name, header_row, columns, row_count FROM document_sheets WHERE document_id = $1 ORDER BY sheet_index`,
    [doc.id],
  );
  return NextResponse.json({ document: presentDocument(doc), page_stats: pageStats, sheets, history });
});
