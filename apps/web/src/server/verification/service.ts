import { audit } from "../audit";
import { one, query, transaction } from "../db";
import { env } from "../env";
import { compareInvoiceSets, type ComparableInvoice, type ComparisonType } from "./compare";

async function loadComparable(documentId: string): Promise<ComparableInvoice[]> {
  const invoices = await query<ComparableInvoice & { source_pages: number[]; source_sheet: string | null; source_row: number | null }>(
    `SELECT id, invoice_number, invoice_date, supplier_name, customer_name, subtotal, tax, total, currency, source_pages, source_sheet, source_row
       FROM invoices WHERE document_id = $1 AND review_status <> 'rejected' ORDER BY source_index`,
    [documentId],
  );
  const items = await query<{ invoice_id: string; description: string | null; quantity: string | null; unit_price: string | null; amount: string | null }>(
    `SELECT li.invoice_id, li.description, li.quantity, li.unit_price, li.amount FROM invoice_line_items li
       JOIN invoices i ON i.id = li.invoice_id WHERE i.document_id = $1 ORDER BY li.line_number`,
    [documentId],
  );
  return invoices.map(({ source_pages, source_sheet, source_row, ...inv }) => ({
    ...inv,
    line_items: items.filter((li) => li.invoice_id === inv.id),
    source: { pages: source_pages, sheet: source_sheet, row: source_row },
  }));
}

export async function runComparison(
  leftId: string,
  rightId: string,
  opts: { triggeredBy: "manual" | "automatic"; userId: string | null },
): Promise<{ comparisonId: string }> {
  const docs = await query<{ id: string; file_kind: string }>("SELECT id, file_kind FROM documents WHERE id = ANY($1::uuid[])", [[leftId, rightId]]);
  const kindOf = (id: string) => docs.find((d) => d.id === id)?.file_kind;
  const lk = kindOf(leftId);
  const rk = kindOf(rightId);
  if (!lk || !rk) throw new Error("document not found");
  const isSheet = (k: string) => k === "spreadsheet" || k === "csv";
  // Spreadsheets always go on the right so reports read "PDF vs ledger".
  let [l, r] = [leftId, rightId];
  if (isSheet(lk) && !isSheet(rk)) [l, r] = [rightId, leftId];
  const type: ComparisonType = !isSheet(lk) && !isSheet(rk) ? "pdf_pdf" : isSheet(lk) !== isSheet(rk) ? "pdf_spreadsheet" : "generic";

  const report = compareInvoiceSets(await loadComparable(l), await loadComparable(r), type, env().AMOUNT_TOLERANCE);

  const comparisonId = await transaction(async (client) => {
    if (opts.triggeredBy === "automatic") {
      await client.query(
        `DELETE FROM document_comparisons WHERE triggered_by = 'automatic' AND
           ((left_document_id = $1 AND right_document_id = $2) OR (left_document_id = $2 AND right_document_id = $1))`,
        [l, r],
      );
    }
    const row = await client.query<{ id: string }>(
      `INSERT INTO document_comparisons (left_document_id, right_document_id, comparison_type, outcome, matched_pairs, discrepancy_count,
         unmatched_left, unmatched_right, requires_review, summary, triggered_by, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12) RETURNING id`,
      [l, r, type, report.outcome, report.pairs.length, report.discrepancy_count, report.unmatched_left.length, report.unmatched_right.length,
        report.requires_review, JSON.stringify({ tolerance: env().AMOUNT_TOLERANCE }), opts.triggeredBy, opts.userId],
    );
    const id = row.rows[0].id;
    for (const pair of report.pairs) {
      for (const f of pair.fields) {
        await client.query(
          `INSERT INTO comparison_discrepancies (comparison_id, left_invoice_id, right_invoice_id, match_basis, field, status, left_value, right_value, difference, left_source, right_source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb)`,
          [id, pair.left.id, pair.right.id, pair.match_basis, f.field, f.status, f.left_value, f.right_value, f.difference, JSON.stringify(pair.left.source), JSON.stringify(pair.right.source)],
        );
      }
    }
    for (const [side, list] of [["left", report.unmatched_left], ["right", report.unmatched_right]] as const) {
      for (const inv of list) {
        await client.query(
          `INSERT INTO comparison_discrepancies (comparison_id, left_invoice_id, right_invoice_id, match_basis, field, status, left_value, right_value, left_source, right_source)
           VALUES ($1,$2,$3,'unmatched','invoice','unmatched',$4,$5,$6::jsonb,$7::jsonb)`,
          [id, side === "left" ? inv.id : null, side === "right" ? inv.id : null,
            side === "left" ? inv.invoice_number : null, side === "right" ? inv.invoice_number : null,
            JSON.stringify(side === "left" ? inv.source : {}), JSON.stringify(side === "right" ? inv.source : {})],
        );
      }
    }
    return id;
  });
  await audit({ documentId: l, actorId: opts.userId, eventType: "comparison.created", stage: "CROSS_DOCUMENT_VERIFICATION", message: `Compared with document ${r}: ${report.outcome}`, details: { comparison_id: comparisonId, discrepancies: report.discrepancy_count } });
  return { comparisonId };
}

export async function getComparison(id: string): Promise<(Record<string, unknown> & { left_document_id: string; right_document_id: string; discrepancies: Record<string, unknown>[] }) | null> {
  const cmp = await one<Record<string, unknown> & { left_document_id: string; right_document_id: string }>(
    `SELECT c.*, l.original_filename AS left_filename, r.original_filename AS right_filename
       FROM document_comparisons c JOIN documents l ON l.id = c.left_document_id JOIN documents r ON r.id = c.right_document_id
      WHERE c.id = $1`,
    [id],
  );
  if (!cmp) return null;
  const discrepancies = await query<Record<string, unknown>>(
    `SELECT d.*, li.invoice_number AS left_invoice_number, ri.invoice_number AS right_invoice_number
       FROM comparison_discrepancies d
       LEFT JOIN invoices li ON li.id = d.left_invoice_id LEFT JOIN invoices ri ON ri.id = d.right_invoice_id
      WHERE d.comparison_id = $1 ORDER BY d.left_invoice_id NULLS LAST, d.created_at`,
    [id],
  );
  return { ...cmp, discrepancies };
}
