import { describe, expect, it } from "vitest";
import { requiresReview, validateInvoice, type InvoiceForValidation } from "@/server/validation/financial";

const base: InvoiceForValidation = {
  invoice_number: "INV-1",
  invoice_date: "2026-11-15",
  supplier_name: "Northwind",
  subtotal: "3000.00",
  tax: "300.00",
  total: "3300.00",
  currency: "USD",
  line_items: [
    { quantity: "2", unit_price: "1250.00", amount: "2500.00" },
    { quantity: "1", unit_price: "500.00", amount: "500.00" },
  ],
};
const opts = { tolerance: 0.02, today: new Date("2026-12-12T00:00:00Z") };
const codes = (inv: InvoiceForValidation) => validateInvoice(inv, opts).map((i) => i.rule_code);

describe("financial validation", () => {
  it("passes a consistent invoice", () => {
    expect(validateInvoice(base, opts)).toEqual([]);
    expect(requiresReview([])).toBe(false);
  });

  it("detects missing required fields", () => {
    expect(codes({ ...base, invoice_number: null, supplier_name: null, invoice_date: null })).toEqual(
      expect.arrayContaining(["MISSING_INVOICE_NUMBER", "MISSING_SUPPLIER", "MISSING_DATE"]),
    );
  });

  it("detects incorrect totals beyond tolerance only", () => {
    expect(codes({ ...base, total: "3300.01" })).toEqual([]);
    const issue = validateInvoice({ ...base, total: "3350.00" }, opts).find((i) => i.rule_code === "TOTAL_MISMATCH");
    expect(issue).toMatchObject({ expected_value: "3300.00", actual_value: "3350.00", severity: "error" });
  });

  it("uses exact decimal arithmetic (no float drift)", () => {
    // 0.2 + 0.1 !== 0.3 in IEEE floats; Decimal must treat it as exact.
    expect(codes({ ...base, subtotal: "0.2", tax: "0.1", total: "0.3", line_items: [] })).toEqual([]);
    expect(codes({ ...base, subtotal: "0.2", tax: "0.1", total: "0.31", line_items: [] })).toEqual([]); // within 0.02
    expect(validateInvoice({ ...base, subtotal: "0.2", tax: "0.1", total: "0.3", line_items: [] }, { ...opts, tolerance: 0 })).toEqual([]);
  });

  it("validates line items qty x unit price and sum vs subtotal", () => {
    const bad = { ...base, line_items: [{ quantity: "2", unit_price: "1250.00", amount: "2600.00" }, base.line_items[1]] };
    expect(codes(bad)).toEqual(expect.arrayContaining(["LINE_ITEM_MISMATCH", "LINE_ITEMS_SUBTOTAL_MISMATCH"]));
  });

  it("accounts for discount and shipping when present", () => {
    expect(codes({ ...base, discount: "100.00", shipping: "50.00", total: "3250.00" })).toEqual([]);
    expect(codes({ ...base, discount: "100.00", total: "3300.00" })).toContain("TOTAL_MISMATCH");
  });

  it("flags negative, invalid and suspicious amounts", () => {
    expect(codes({ ...base, total: "-3300.00", subtotal: "-3000.00", tax: "-300.00", line_items: [] })).toContain("NEGATIVE_AMOUNT");
    expect(codes({ ...base, tax: "abc" })).toContain("INVALID_NUMBER");
    expect(validateInvoice(base, { ...opts, suspiciousAmount: 1000 }).map((i) => i.rule_code)).toContain("SUSPICIOUS_AMOUNT");
  });

  it("flags invalid currency, future dates and unverifiable totals", () => {
    expect(codes({ ...base, currency: "$" })).toContain("INVALID_CURRENCY");
    expect(codes({ ...base, invoice_date: "2027-06-01" })).toContain("FUTURE_DATE");
    expect(codes({ ...base, subtotal: null, line_items: [] })).toContain("TOTAL_UNVERIFIABLE");
  });

  it("routes uncertain fields and conflicts to review", () => {
    expect(requiresReview([], ["currency"])).toBe(true);
    expect(requiresReview([], [], [{ field: "total" }])).toBe(true);
  });
});
