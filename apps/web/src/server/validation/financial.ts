import Decimal from "decimal.js";
import { REQUIRED_FIELDS } from "../ai/schema";
import { normalizeCurrency, toDecimal } from "./normalize";

export type Severity = "error" | "warning" | "info";

export interface ValidationIssue {
  rule_code: string;
  severity: Severity;
  field: string | null;
  message: string;
  expected_value?: string | null;
  actual_value?: string | null;
}

export interface InvoiceForValidation {
  invoice_number: string | null;
  invoice_date: string | null;
  supplier_name: string | null;
  customer_name?: string | null;
  subtotal: string | number | null;
  tax: string | number | null;
  discount?: string | number | null;
  shipping?: string | number | null;
  other_charges?: string | number | null;
  total: string | number | null;
  currency: string | null;
  line_items: { quantity: string | number | null; unit_price: string | number | null; amount: string | number | null }[];
}

export interface ValidationOptions {
  tolerance: number;          // absolute amount tolerance, e.g. 0.02
  suspiciousAmount?: number;  // totals above this are flagged for review
  today?: Date;
}

const fmt = (d: Decimal) => d.toFixed(2);

export function validateInvoice(inv: InvoiceForValidation, opts: ValidationOptions): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const tol = new Decimal(opts.tolerance);
  const push = (i: ValidationIssue) => issues.push(i);

  // 1-4: required fields
  for (const field of REQUIRED_FIELDS) {
    const v = (inv as unknown as Record<string, unknown>)[field];
    if (v === null || v === undefined || v === "") {
      const code =
        field === "invoice_number" ? "MISSING_INVOICE_NUMBER"
        : field === "supplier_name" ? "MISSING_SUPPLIER"
        : field === "invoice_date" ? "MISSING_DATE"
        : field === "currency" ? "MISSING_CURRENCY"
        : "MISSING_TOTAL";
      push({ rule_code: code, severity: "error", field, message: `Required field "${field}" is missing` });
    }
  }

  // 10: invalid numeric values
  const amounts: Record<string, Decimal | null> = {};
  for (const field of ["subtotal", "tax", "discount", "shipping", "other_charges", "total"] as const) {
    const raw = inv[field];
    const d = toDecimal(raw);
    if (raw !== null && raw !== undefined && raw !== "" && d === null) {
      push({ rule_code: "INVALID_NUMBER", severity: "error", field, message: `${field} is not a valid number`, actual_value: String(raw) });
    }
    amounts[field] = d;
  }

  if (inv.currency && !normalizeCurrency(inv.currency)) {
    push({ rule_code: "INVALID_CURRENCY", severity: "error", field: "currency", message: "Currency is not an ISO 4217 code", actual_value: inv.currency });
  }

  if (inv.invoice_date) {
    const date = new Date(`${inv.invoice_date}T00:00:00Z`);
    const today = opts.today ?? new Date();
    if (Number.isNaN(date.getTime())) {
      push({ rule_code: "INVALID_DATE", severity: "error", field: "invoice_date", message: "Invoice date is not a valid date", actual_value: inv.invoice_date });
    } else if (date.getTime() > today.getTime() + 86_400_000 * 2) {
      push({ rule_code: "FUTURE_DATE", severity: "warning", field: "invoice_date", message: "Invoice date is in the future", actual_value: inv.invoice_date });
    }
  }

  // 11: negative / suspicious
  for (const [field, d] of Object.entries(amounts)) {
    if (d && d.isNegative() && field !== "discount") {
      push({ rule_code: "NEGATIVE_AMOUNT", severity: "warning", field, message: `${field} is negative (credit note?)`, actual_value: fmt(d) });
    }
  }
  if (amounts.total && opts.suspiciousAmount && amounts.total.abs().gt(opts.suspiciousAmount)) {
    push({ rule_code: "SUSPICIOUS_AMOUNT", severity: "warning", field: "total", message: `Total exceeds review threshold ${opts.suspiciousAmount}`, actual_value: fmt(amounts.total) });
  }

  // 5-6: subtotal + tax (+ recorded adjustments) = total
  const { subtotal, tax, discount, shipping, other_charges: other, total } = amounts;
  if (subtotal && total) {
    const expected = subtotal
      .plus(tax ?? 0)
      .plus(shipping ?? 0)
      .plus(other ?? 0)
      .minus(discount ? discount.abs() : 0);
    const diff = total.minus(expected).abs();
    if (diff.gt(tol)) {
      const hasAdjustments = Boolean(discount || shipping || other);
      push({
        rule_code: "TOTAL_MISMATCH",
        severity: "error",
        field: "total",
        message: hasAdjustments
          ? "Total does not equal subtotal + tax + shipping + other charges - discount"
          : "Total does not equal subtotal + tax",
        expected_value: fmt(expected),
        actual_value: fmt(total),
      });
    }
    if (tax === null) {
      push({ rule_code: "TAX_NOT_STATED", severity: "info", field: "tax", message: "Tax amount not present; total validated without tax" });
    }
  } else if (total && !subtotal) {
    push({ rule_code: "TOTAL_UNVERIFIABLE", severity: "warning", field: "subtotal", message: "Subtotal missing; total cannot be verified arithmetically" });
  }
  if (subtotal && tax && tax.isPositive() && subtotal.isPositive() && tax.gt(subtotal)) {
    push({ rule_code: "TAX_EXCEEDS_SUBTOTAL", severity: "warning", field: "tax", message: "Tax is larger than subtotal", actual_value: fmt(tax) });
  }

  // 7: line items
  let lineSum = new Decimal(0);
  let lineSumComplete = inv.line_items.length > 0;
  inv.line_items.forEach((item, idx) => {
    const qty = toDecimal(item.quantity);
    const price = toDecimal(item.unit_price);
    const amount = toDecimal(item.amount);
    if (qty && price && amount) {
      const expected = qty.times(price);
      if (expected.minus(amount).abs().gt(tol)) {
        push({
          rule_code: "LINE_ITEM_MISMATCH",
          severity: "error",
          field: `line_items[${idx}].amount`,
          message: `Line ${idx + 1}: quantity × unit price does not equal amount`,
          expected_value: fmt(expected),
          actual_value: fmt(amount),
        });
      }
    }
    const lineTotal = amount ?? (qty && price ? qty.times(price) : null);
    if (lineTotal) lineSum = lineSum.plus(lineTotal);
    else lineSumComplete = false;
  });
  if (lineSumComplete && subtotal && lineSum.minus(subtotal).abs().gt(tol)) {
    push({
      rule_code: "LINE_ITEMS_SUBTOTAL_MISMATCH",
      severity: "error",
      field: "subtotal",
      message: "Sum of line items does not equal subtotal",
      expected_value: fmt(lineSum),
      actual_value: fmt(subtotal),
    });
  } else if (lineSumComplete && !subtotal && total && tax === null && lineSum.minus(total).abs().gt(tol)) {
    push({
      rule_code: "LINE_ITEMS_TOTAL_MISMATCH",
      severity: "warning",
      field: "total",
      message: "Sum of line items does not equal total (no subtotal/tax present)",
      expected_value: fmt(lineSum),
      actual_value: fmt(total),
    });
  }

  return issues;
}

export function requiresReview(issues: ValidationIssue[], uncertainFields: string[] = [], conflicts: unknown[] = []): boolean {
  return issues.some((i) => i.severity === "error" || i.severity === "warning") || uncertainFields.length > 0 || conflicts.length > 0;
}
