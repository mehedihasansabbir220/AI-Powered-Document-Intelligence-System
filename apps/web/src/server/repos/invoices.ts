import { query } from "../db";

export async function listInvoicesForDocument(documentId: string, includeRaw: boolean) {
  return listInvoices("i.document_id = $1", [documentId], includeRaw);
}

export async function listInvoices(where: string, params: unknown[], includeRaw: boolean) {
  const invoices = await query<Record<string, unknown> & { id: string }>(
    `SELECT i.*, d.original_filename, d.file_kind
       FROM invoices i JOIN documents d ON d.id = i.document_id
      WHERE ${where} ORDER BY i.source_index`,
    params,
  );
  if (!invoices.length) return [];
  const ids = invoices.map((i) => i.id);
  const items = await query<{ invoice_id: string }>(
    "SELECT * FROM invoice_line_items WHERE invoice_id = ANY($1::uuid[]) ORDER BY line_number", [ids],
  );
  const errors = await query<{ invoice_id: string }>(
    `SELECT id, invoice_id, rule_code, severity, field, message, expected_value, actual_value, is_resolved, resolved_at
       FROM validation_errors WHERE invoice_id = ANY($1::uuid[])
      ORDER BY CASE severity WHEN 'error' THEN 0 WHEN 'warning' THEN 1 ELSE 2 END, created_at`,
    [ids],
  );
  const corrections = await query<{ invoice_id: string }>(
    `SELECT c.invoice_id, c.field, c.old_value, c.new_value, c.reason, c.created_at, u.display_name AS corrected_by
       FROM manual_corrections c JOIN users u ON u.id = c.user_id WHERE c.invoice_id = ANY($1::uuid[]) ORDER BY c.created_at DESC`,
    [ids],
  );
  return invoices.map(({ raw_extraction, search_vector: _sv, duplicate_key: _dk, ...inv }) => ({
    ...inv,
    // Raw model output can contain document text: restricted to reviewers/admins.
    raw_extraction: includeRaw ? raw_extraction : undefined,
    line_items: items.filter((li) => li.invoice_id === inv.id),
    validation_errors: errors.filter((e) => e.invoice_id === inv.id),
    corrections: corrections.filter((c) => c.invoice_id === inv.id),
  }));
}
