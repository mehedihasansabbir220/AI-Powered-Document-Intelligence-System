import { NextResponse } from "next/server";
import { z } from "zod";
import { query } from "@/server/db";
import { parseQuery, route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";

const schema = z.object({ from: z.coerce.number().int().min(1).default(1), limit: z.coerce.number().int().min(1).max(50).default(10) });

export const GET = route<{ id: string }>({}, async (req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const p = parseQuery(req, schema);
  if (doc.file_kind === "spreadsheet" || doc.file_kind === "csv") {
    const sheets = await query(
      `SELECT sheet_index, sheet_name, header_row, columns, row_count,
              (SELECT coalesce(jsonb_agg(r.value), '[]'::jsonb) FROM (SELECT value FROM jsonb_array_elements(rows) WITH ORDINALITY ORDER BY ordinality LIMIT 200) r) AS rows
         FROM document_sheets WHERE document_id = $1 ORDER BY sheet_index`,
      [doc.id],
    );
    return NextResponse.json({ kind: "sheets", sheets });
  }
  const pages = await query(
    `SELECT page_number, status, extraction_method, text_content, char_count, ocr_confidence, tables, error_message
       FROM document_pages WHERE document_id = $1 AND page_number >= $2 ORDER BY page_number LIMIT $3`,
    [doc.id, p.from, p.limit],
  );
  return NextResponse.json({ kind: "pages", page_count: doc.page_count, pages });
});
