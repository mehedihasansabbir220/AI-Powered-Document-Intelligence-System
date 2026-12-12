import crypto from "node:crypto";
import { normalizeCurrency, normalizeInvoiceNumber, normalizeSupplier, toDecimal } from "./normalize";

export interface DuplicateKeyInput {
  supplier_name: string | null;
  invoice_number: string | null;
  invoice_date: string | null;
  currency: string | null;
  total: string | number | null;
}

/**
 * Exact duplicate key over normalized supplier, invoice number, date, currency and total.
 * Returns null when any component is missing: incomplete invoices are never auto-flagged
 * as exact duplicates.
 */
export function duplicateKey(inv: DuplicateKeyInput): string | null {
  const supplier = normalizeSupplier(inv.supplier_name);
  const number = normalizeInvoiceNumber(inv.invoice_number);
  const currency = normalizeCurrency(inv.currency);
  const total = toDecimal(inv.total);
  if (!supplier || !number || !inv.invoice_date || !currency || !total) return null;
  const material = [supplier, number, inv.invoice_date, currency, total.toFixed(2)].join("|");
  return crypto.createHash("sha256").update(material).digest("hex");
}
