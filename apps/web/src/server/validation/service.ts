import { one, pool, query, transaction } from "../db";
import { env } from "../env";
import { duplicateKey } from "./duplicates";
import { requiresReview, validateInvoice, type ValidationIssue } from "./financial";

interface InvoiceRow {
  id: string; document_id: string; source_kind: string; invoice_number: string | null; invoice_date: string | null;
  supplier_name: string | null; customer_name: string | null; subtotal: string | null; tax: string | null; discount: string | null;
  shipping: string | null; other_charges: string | null; total: string | null; currency: string | null; review_status: string;
  uncertain_fields: string[]; conflicts: unknown[]; supplier_normalized: string | null; invoice_number_normalized: string | null;
}

/**
 * Deterministic validation + duplicate detection for one invoice. Replaces its open
 * validation errors and sets review status (reviewer decisions are preserved).
 */
export async function revalidateInvoice(invoiceId: string, opts: { preserveReview?: boolean } = {}): Promise<{ issues: ValidationIssue[]; reviewStatus: string }> {
  const inv = await one<InvoiceRow>("SELECT * FROM invoices WHERE id = $1", [invoiceId]);
  if (!inv) throw new Error("invoice not found");
  const items = await query<{ quantity: string | null; unit_price: string | null; amount: string | null }>(
    "SELECT quantity, unit_price, amount FROM invoice_line_items WHERE invoice_id = $1 ORDER BY line_number", [inv.id],
  );
  const issues = validateInvoice({ ...inv, line_items: items }, { tolerance: env().AMOUNT_TOLERANCE });

  const key = duplicateKey(inv);
  let duplicateOf: string | null = null;
  if (key) {
    // The original is the invoice from the earliest-uploaded document (then position in the
    // document). This is stable across reprocessing, unlike invoice row timestamps. Keys of other
    // invoices are recomputed (not read from storage) so the outcome does not depend on the
    // order in which documents finish processing.
    const candidates = await query<InvoiceRow>(
      `SELECT o.* FROM invoices o
         JOIN documents od ON od.id = o.document_id
         JOIN invoices me ON me.id = $5
         JOIN documents md ON md.id = me.document_id
        WHERE o.invoice_number_normalized = $1 AND o.supplier_normalized = $2 AND o.document_id <> $3 AND o.source_kind = $4
          AND (od.created_at, o.source_index, o.id) < (md.created_at, me.source_index, me.id)
        ORDER BY od.created_at, o.source_index, o.id`,
      [inv.invoice_number_normalized, inv.supplier_normalized, inv.document_id, inv.source_kind, inv.id],
    );
    const dup = candidates.find((c) => duplicateKey(c) === key);
    if (dup) {
      duplicateOf = dup.id;
      issues.push({ rule_code: "DUPLICATE_INVOICE", severity: "error", field: "invoice_number", message: "Exact duplicate of an invoice in another document (supplier, number, date, currency and total match)", actual_value: dup.document_id });
    }
  }
  if (!duplicateOf && inv.invoice_number_normalized && inv.supplier_normalized) {
    // Similar (not exact) duplicates are flagged for review, never rejected automatically.
    // Later exact copies of this invoice are excluded: they carry DUPLICATE_INVOICE themselves,
    // and the original should not be sent for review a second time because a copy exists.
    const others = await query<InvoiceRow>(
      `SELECT * FROM invoices WHERE invoice_number_normalized = $1 AND supplier_normalized = $2 AND document_id <> $3 AND source_kind = $4
        ORDER BY created_at`,
      [inv.invoice_number_normalized, inv.supplier_normalized, inv.document_id, inv.source_kind],
    );
    const similar = others.find((o) => !key || duplicateKey(o) !== key);
    if (similar) issues.push({ rule_code: "POSSIBLE_DUPLICATE", severity: "warning", field: "invoice_number", message: "Another invoice from this supplier has the same number but different details", actual_value: similar.document_id });
  }

  const needsReview = inv.source_kind === "ledger_row"
    ? issues.some((i) => i.severity === "error")
    : requiresReview(issues, inv.uncertain_fields, inv.conflicts);
  const computed = needsReview ? "needs_review" : "auto_approved";

  await transaction(async (client) => {
    await client.query("DELETE FROM validation_errors WHERE invoice_id = $1 AND NOT is_resolved", [inv.id]);
    for (const i of issues) {
      // An issue a reviewer already resolved (same rule+field) stays resolved.
      const resolved = await client.query(
        "SELECT 1 FROM validation_errors WHERE invoice_id = $1 AND rule_code = $2 AND field IS NOT DISTINCT FROM $3 AND is_resolved", [inv.id, i.rule_code, i.field],
      );
      if (resolved.rowCount) continue;
      await client.query(
        `INSERT INTO validation_errors (invoice_id, document_id, rule_code, severity, field, message, expected_value, actual_value)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [inv.id, inv.document_id, i.rule_code, i.severity, i.field, i.message, i.expected_value ?? null, i.actual_value ?? null],
      );
    }
    // Only write when something changes: an unconditional UPDATE would bump updated_at (the version used
    // for optimistic locking) whenever a related invoice is re-checked, making a reviewer's save fail.
    await client.query(
      `UPDATE invoices SET duplicate_key = $2, duplicate_of_invoice_id = $3,
         review_status = CASE WHEN $5 AND review_status IN ('corrected','approved','rejected') THEN review_status ELSE $4 END
       WHERE id = $1
         AND (duplicate_key IS DISTINCT FROM $2 OR duplicate_of_invoice_id IS DISTINCT FROM $3::uuid
              OR review_status IS DISTINCT FROM CASE WHEN $5 AND review_status IN ('corrected','approved','rejected') THEN review_status ELSE $4 END)`,
      [inv.id, key, duplicateOf, computed, opts.preserveReview ?? true],
    );
  });
  const after = await one<{ review_status: string }>("SELECT review_status FROM invoices WHERE id = $1", [inv.id]);
  return { issues, reviewStatus: after!.review_status };
}

/** Invoices in other documents that share supplier + invoice number (potential duplicates). */
export async function relatedInvoiceIds(invoiceIds: string[]): Promise<string[]> {
  if (!invoiceIds.length) return [];
  const rows = await query<{ id: string }>(
    `SELECT DISTINCT o.id FROM invoices i
       JOIN invoices o ON o.invoice_number_normalized = i.invoice_number_normalized
                      AND o.supplier_normalized = i.supplier_normalized
                      AND o.source_kind = i.source_kind
                      AND o.document_id <> i.document_id
      WHERE i.id = ANY($1::uuid[]) AND i.invoice_number_normalized IS NOT NULL AND i.supplier_normalized IS NOT NULL`,
    [invoiceIds],
  );
  return rows.map((r) => r.id).filter((id) => !invoiceIds.includes(id));
}

/**
 * Serializes duplicate-sensitive validation across workers with a Postgres advisory lock,
 * so two documents finishing at the same moment cannot both miss each other.
 */
export async function withValidationLock<T>(fn: () => Promise<T>): Promise<T> {
  const client = await pool().connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('documind:financial_validation'))");
    return await fn();
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext('documind:financial_validation'))").catch(() => undefined);
    client.release();
  }
}
