import { NextResponse } from "next/server";
import { z } from "zod";
import { audit } from "@/server/audit";
import { one, transaction } from "@/server/db";
import { HttpError, notFound, parseJson, route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";
import { listInvoices } from "@/server/repos/invoices";
import { normalizeInvoiceNumber, normalizeSupplier } from "@/server/validation/normalize";
import { relatedInvoiceIds, revalidateInvoice, withValidationLock } from "@/server/validation/service";

async function loadInvoice(user: Parameters<typeof getAccessibleDocument>[0], id: string, includeRaw: boolean) {
  const row = await one<{ document_id: string }>("SELECT document_id FROM invoices WHERE id = $1", [id]);
  if (!row) throw notFound("Invoice");
  await getAccessibleDocument(user, row.document_id); // enforces document-level access
  return (await listInvoices("i.id = $1", [id], includeRaw))[0];
}

export const GET = route<{ id: string }>({}, async (_req, { user, params }) => {
  return NextResponse.json({ invoice: await loadInvoice(user, uuidParam(params.id), user.role !== "viewer") });
});

const decimalString = z
  .union([z.string(), z.number()])
  .transform((v) => String(v).trim())
  .refine((v) => /^-?\d{1,14}(\.\d{1,4})?$/.test(v), "must be a decimal number with up to 4 decimals")
  .nullable();

const lineItem = z.object({
  description: z.string().max(1000).nullable(),
  quantity: decimalString,
  unit_price: decimalString,
  amount: decimalString,
  source_page: z.number().int().positive().nullable().optional(),
});

const patchSchema = z
  .object({
    invoice_number: z.string().trim().min(1).max(100).nullable(),
    invoice_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((d) => !Number.isNaN(Date.parse(d)), "invalid date").nullable(),
    supplier_name: z.string().trim().min(1).max(300).nullable(),
    customer_name: z.string().trim().min(1).max(300).nullable(),
    subtotal: decimalString,
    tax: decimalString,
    discount: decimalString,
    shipping: decimalString,
    other_charges: decimalString,
    total: decimalString,
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "ISO 4217 code").nullable(),
    line_items: z.array(lineItem).max(500),
    review_status: z.enum(["approved", "rejected", "needs_review"]),
    reason: z.string().max(1000),
    expected_updated_at: z.string(),
  })
  .partial()
  .strict();

const SCALAR_FIELDS = ["invoice_number", "invoice_date", "supplier_name", "customer_name", "subtotal", "tax", "discount", "shipping", "other_charges", "total", "currency"] as const;

/**
 * Manual correction. Every changed field is recorded in manual_corrections, the
 * invoice is re-validated deterministically, and the audit log is updated.
 * Optional optimistic concurrency via expected_updated_at.
 */
export const PATCH = route<{ id: string }>({ role: "reviewer" }, async (req, { user, params }) => {
  const id = uuidParam(params.id);
  const body = await parseJson(req, patchSchema);
  const current = await loadInvoice(user, id, false);
  // Compare as epoch milliseconds. updated_at comes back from pg as a Date; String(Date) drops the
  // milliseconds, which made nearly every save look like a conflict.
  const millis = (v: unknown) => (v instanceof Date ? v.getTime() : new Date(String(v)).getTime());
  if (body.expected_updated_at && millis(body.expected_updated_at) !== millis(current.updated_at)) {
    throw new HttpError(409, "conflict", "Invoice was modified by someone else. Reload and try again.");
  }

  const changes: { field: string; old: string | null; new: string | null }[] = [];
  const norm = (v: unknown) => (v === null || v === undefined ? null : String(v));
  const sameValue = (field: string, a: string | null, b: string | null) => {
    if (a === null || b === null) return a === b;
    if (["subtotal", "tax", "discount", "shipping", "other_charges", "total"].includes(field)) return Number(a) === Number(b);
    return a === b;
  };

  await transaction(async (client) => {
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const field of SCALAR_FIELDS) {
      if (!(field in body)) continue;
      const next = norm(body[field]);
      const prev = norm(current[field]);
      if (sameValue(field, prev, next)) continue;
      changes.push({ field, old: prev, new: next });
      values.push(next);
      sets.push(`${field} = $${values.length}`);
      if (field === "invoice_number") { values.push(normalizeInvoiceNumber(next)); sets.push(`invoice_number_normalized = $${values.length}`); }
      if (field === "supplier_name") { values.push(normalizeSupplier(next)); sets.push(`supplier_normalized = $${values.length}`); }
    }
    if (body.line_items) {
      const before = JSON.stringify(current.line_items.map((li) => [li.description, norm(li.quantity), norm(li.unit_price), norm(li.amount)]));
      const after = JSON.stringify(body.line_items.map((li) => [li.description, li.quantity, li.unit_price, li.amount]));
      if (before !== after) {
        changes.push({ field: "line_items", old: `${current.line_items.length} item(s)`, new: `${body.line_items.length} item(s)` });
        await client.query("DELETE FROM invoice_line_items WHERE invoice_id = $1", [id]);
        for (const [i, li] of body.line_items.entries()) {
          await client.query(
            `INSERT INTO invoice_line_items (invoice_id, line_number, description, quantity, unit_price, amount, source_page) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [id, i + 1, li.description, li.quantity, li.unit_price, li.amount, li.source_page ?? null],
          );
        }
      }
    }
    if (changes.length) {
      // Corrected fields are no longer uncertain/missing.
      values.push(changes.map((c) => c.field));
      sets.push(`uncertain_fields = array(SELECT unnest(uncertain_fields) EXCEPT SELECT unnest($${values.length}::text[]))`);
      sets.push(`missing_fields = array(SELECT unnest(missing_fields) EXCEPT SELECT unnest($${values.length}::text[]))`);
      sets.push(`review_status = 'corrected'`);
    }
    if (sets.length) await client.query(`UPDATE invoices SET ${sets.join(", ")} WHERE id = $1`, values);
    for (const c of changes) {
      await client.query(
        `INSERT INTO manual_corrections (invoice_id, user_id, field, old_value, new_value, reason) VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, user.id, c.field, c.old, c.new, body.reason ?? null],
      );
    }
  });

  const { reviewStatus } = await withValidationLock(async () => {
    const result = await revalidateInvoice(id);
    for (const related of await relatedInvoiceIds([id])) await revalidateInvoice(related);
    return result;
  });
  if (body.review_status) {
    if (body.review_status === "approved") {
      const open = await one<{ n: number }>(
        "SELECT count(*)::int AS n FROM validation_errors WHERE invoice_id = $1 AND NOT is_resolved AND severity = 'error'", [id],
      );
      if (open!.n > 0 && !body.reason) {
        throw new HttpError(422, "unresolved_errors", "Corrections were saved, but the invoice still has unresolved validation errors. Fix them, resolve them, or provide a reason to approve anyway.");
      }
    }
    await one("UPDATE invoices SET review_status = $2 WHERE id = $1 RETURNING id", [id, body.review_status]);
  }
  await audit({
    documentId: String(current.document_id), invoiceId: id, actorId: user.id, eventType: "invoice.corrected",
    message: changes.length ? `Corrected ${changes.map((c) => c.field).join(", ")}` : `Review status set to ${body.review_status ?? reviewStatus}`,
    details: { fields: changes.map((c) => c.field), review_status: body.review_status ?? null },
  });
  return NextResponse.json({ invoice: await loadInvoice(user, id, true), changes: changes.length });
});
