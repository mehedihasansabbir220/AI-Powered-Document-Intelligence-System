import Decimal from "decimal.js";
import { normalizeCurrency, normalizeInvoiceNumber, normalizeSupplier, toDecimal } from "../validation/normalize";

export interface ComparableLineItem {
  description: string | null;
  quantity: string | null;
  unit_price: string | null;
  amount: string | null;
}

export interface ComparableInvoice {
  id: string;
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  customer_name: string | null;
  subtotal: string | null;
  tax: string | null;
  total: string | null;
  currency: string | null;
  line_items?: ComparableLineItem[];
  source: { pages?: number[]; sheet?: string | null; row?: number | null };
}

export type ComparisonType = "pdf_pdf" | "pdf_spreadsheet" | "generic";
export type FieldStatus = "match" | "mismatch" | "missing_left" | "missing_right";

export interface FieldResult {
  field: string;
  status: FieldStatus;
  left_value: string | null;
  right_value: string | null;
  difference: string | null;
}

export interface PairResult {
  left: ComparableInvoice;
  right: ComparableInvoice;
  match_basis: "invoice_number" | "supplier_date_total";
  fields: FieldResult[];
}

export interface ComparisonReport {
  comparison_type: ComparisonType;
  outcome: "match" | "mismatch" | "partial" | "no_match";
  pairs: PairResult[];
  unmatched_left: ComparableInvoice[];
  unmatched_right: ComparableInvoice[];
  discrepancy_count: number;
  requires_review: boolean;
}

const FIELDS_BY_TYPE: Record<ComparisonType, string[]> = {
  pdf_pdf: ["invoice_number", "supplier_name", "customer_name", "invoice_date", "subtotal", "tax", "total", "currency", "line_items"],
  // Ledgers rarely carry customer and line items; "amount" maps to total.
  pdf_spreadsheet: ["invoice_number", "supplier_name", "invoice_date", "subtotal", "tax", "total", "currency"],
  generic: ["invoice_number", "supplier_name", "customer_name", "invoice_date", "subtotal", "tax", "total", "currency"],
};

const MONEY = new Set(["subtotal", "tax", "total"]);

function compareField(field: string, l: ComparableInvoice, r: ComparableInvoice, tolerance: Decimal): FieldResult {
  if (field === "line_items") return compareLineItems(l.line_items ?? [], r.line_items ?? [], tolerance);
  const lv = (l as unknown as Record<string, string | null>)[field] ?? null;
  const rv = (r as unknown as Record<string, string | null>)[field] ?? null;
  const base = { field, left_value: lv, right_value: rv, difference: null };
  if (lv === null && rv === null) return { ...base, status: "match" };
  if (lv === null) return { ...base, status: "missing_left" };
  if (rv === null) return { ...base, status: "missing_right" };
  if (MONEY.has(field)) {
    const a = toDecimal(lv);
    const b = toDecimal(rv);
    if (!a || !b) return { ...base, status: "mismatch" };
    const diff = a.minus(b);
    return { ...base, status: diff.abs().lte(tolerance) ? "match" : "mismatch", difference: diff.toFixed(2) };
  }
  const norm =
    field === "supplier_name" || field === "customer_name" ? normalizeSupplier
    : field === "invoice_number" ? normalizeInvoiceNumber
    : field === "currency" ? normalizeCurrency
    : (v: string | null) => (v ? v.trim().toLowerCase() : null);
  return { ...base, status: norm(lv) === norm(rv) ? "match" : "mismatch" };
}

function compareLineItems(left: ComparableLineItem[], right: ComparableLineItem[], tolerance: Decimal): FieldResult {
  const summarize = (items: ComparableLineItem[]) =>
    items.length ? `${items.length} items, sum ${items.reduce((s, i) => s.plus(toDecimal(i.amount) ?? 0), new Decimal(0)).toFixed(2)}` : null;
  const lv = summarize(left);
  const rv = summarize(right);
  if (!left.length && !right.length) return { field: "line_items", status: "match", left_value: null, right_value: null, difference: null };
  if (!left.length) return { field: "line_items", status: "missing_left", left_value: null, right_value: rv, difference: null };
  if (!right.length) return { field: "line_items", status: "missing_right", left_value: lv, right_value: null, difference: null };
  let ok = left.length === right.length;
  if (ok) {
    for (let i = 0; i < left.length; i++) {
      const a = toDecimal(left[i].amount);
      const b = toDecimal(right[i].amount);
      const qa = toDecimal(left[i].quantity);
      const qb = toDecimal(right[i].quantity);
      if (!a || !b || a.minus(b).abs().gt(tolerance) || (qa && qb && !qa.eq(qb))) {
        ok = false;
        break;
      }
    }
  }
  const sumL = left.reduce((s, i) => s.plus(toDecimal(i.amount) ?? 0), new Decimal(0));
  const sumR = right.reduce((s, i) => s.plus(toDecimal(i.amount) ?? 0), new Decimal(0));
  return { field: "line_items", status: ok ? "match" : "mismatch", left_value: lv, right_value: rv, difference: sumL.minus(sumR).toFixed(2) };
}

/**
 * Match invoices across two documents.
 * 1. Exact match on normalized invoice number (+ supplier when both sides have one).
 * 2. Fallback: identical normalized supplier + date + total (flagged as weaker basis).
 * Text similarity alone is never treated as a match.
 */
export function compareInvoiceSets(
  left: ComparableInvoice[],
  right: ComparableInvoice[],
  type: ComparisonType,
  toleranceAmount: number,
): ComparisonReport {
  const tolerance = new Decimal(toleranceAmount);
  const remainingRight = new Set(right.map((_, i) => i));
  const pairs: PairResult[] = [];
  const unmatchedLeft: ComparableInvoice[] = [];

  for (const l of left) {
    const ln = normalizeInvoiceNumber(l.invoice_number);
    const ls = normalizeSupplier(l.supplier_name);
    let matchIdx: number | null = null;
    let basis: PairResult["match_basis"] = "invoice_number";
    if (ln) {
      const candidates = [...remainingRight].filter((i) => normalizeInvoiceNumber(right[i].invoice_number) === ln);
      const exact = candidates.filter((i) => {
        const rs = normalizeSupplier(right[i].supplier_name);
        return !ls || !rs || rs === ls;
      });
      matchIdx = (exact.length ? exact : candidates)[0] ?? null;
    }
    if (matchIdx === null) {
      const lt = toDecimal(l.total);
      matchIdx =
        [...remainingRight].find((i) => {
          const r = right[i];
          const rt = toDecimal(r.total);
          return Boolean(ls && l.invoice_date && lt && rt && normalizeSupplier(r.supplier_name) === ls && r.invoice_date === l.invoice_date && lt.minus(rt).abs().lte(tolerance));
        }) ?? null;
      basis = "supplier_date_total";
    }
    if (matchIdx === null) {
      unmatchedLeft.push(l);
      continue;
    }
    remainingRight.delete(matchIdx);
    const r = right[matchIdx];
    pairs.push({ left: l, right: r, match_basis: basis, fields: FIELDS_BY_TYPE[type].map((f) => compareField(f, l, r, tolerance)) });
  }

  const unmatchedRight = [...remainingRight].map((i) => right[i]);
  const discrepancyCount = pairs.reduce((n, p) => n + p.fields.filter((f) => f.status !== "match").length, 0);
  const outcome: ComparisonReport["outcome"] =
    pairs.length === 0 ? "no_match"
    : discrepancyCount > 0 ? "mismatch"
    : unmatchedLeft.length || (type === "pdf_pdf" && unmatchedRight.length) ? "partial"
    : "match";
  return {
    comparison_type: type,
    outcome,
    pairs,
    unmatched_left: unmatchedLeft,
    unmatched_right: unmatchedRight,
    discrepancy_count: discrepancyCount,
    requires_review: outcome !== "match" || pairs.some((p) => p.match_basis !== "invoice_number"),
  };
}
