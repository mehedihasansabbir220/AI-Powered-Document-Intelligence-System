import { describe, expect, it } from "vitest";
import { compareInvoiceSets, type ComparableInvoice } from "@/server/verification/compare";

const inv = (o: Partial<ComparableInvoice>): ComparableInvoice => ({
  id: Math.random().toString(36).slice(2),
  invoice_number: "INV-1",
  invoice_date: "2026-11-15",
  supplier_name: "Northwind Analytics Ltd",
  customer_name: "Contoso",
  subtotal: "3000.00",
  tax: "300.00",
  total: "3300.00",
  currency: "USD",
  line_items: [{ description: "Setup", quantity: "2", unit_price: "1250", amount: "2500" }, { description: "Support", quantity: "1", unit_price: "500", amount: "500" }],
  source: { pages: [1] },
  ...o,
});

describe("cross-document verification", () => {
  it("matches identical PDFs", () => {
    const r = compareInvoiceSets([inv({})], [inv({ invoice_number: "inv 1", supplier_name: "NORTHWIND ANALYTICS LIMITED" })], "pdf_pdf", 0.02);
    expect(r.outcome).toBe("match");
    expect(r.discrepancy_count).toBe(0);
    expect(r.requires_review).toBe(false);
  });

  it("reports field-level amount discrepancies with differences", () => {
    const r = compareInvoiceSets([inv({})], [inv({ total: "3350.00", tax: "350.00" })], "pdf_pdf", 0.02);
    expect(r.outcome).toBe("mismatch");
    const total = r.pairs[0].fields.find((f) => f.field === "total")!;
    expect(total).toMatchObject({ status: "mismatch", difference: "-50.00" });
    expect(r.requires_review).toBe(true);
  });

  it("detects line item differences in PDF vs PDF", () => {
    const r = compareInvoiceSets([inv({})], [inv({ line_items: [{ description: "Setup", quantity: "3", unit_price: "1250", amount: "2500" }] })], "pdf_pdf", 0.02);
    expect(r.pairs[0].fields.find((f) => f.field === "line_items")!.status).toBe("mismatch");
  });

  it("compares PDF vs spreadsheet rows without requiring customer or line items", () => {
    const row = inv({ customer_name: null, line_items: [], source: { sheet: "Ledger", row: 4 } });
    const other = inv({ id: "x", invoice_number: "INV-2", customer_name: null, line_items: [], source: { sheet: "Ledger", row: 5 } });
    const r = compareInvoiceSets([inv({})], [row, other], "pdf_spreadsheet", 0.02);
    expect(r.outcome).toBe("match");
    expect(r.pairs[0].right.source).toEqual({ sheet: "Ledger", row: 4 });
    expect(r.unmatched_right).toHaveLength(1);
  });

  it("flags missing values on one side", () => {
    const r = compareInvoiceSets([inv({})], [inv({ tax: null })], "pdf_spreadsheet", 0.02);
    expect(r.pairs[0].fields.find((f) => f.field === "tax")!.status).toBe("missing_right");
  });

  it("does not match on similar text alone", () => {
    const r = compareInvoiceSets([inv({})], [inv({ invoice_number: "INV-9", total: "999.00" })], "pdf_pdf", 0.02);
    expect(r.outcome).toBe("no_match");
    expect(r.unmatched_left).toHaveLength(1);
  });

  it("falls back to supplier+date+total and requires review", () => {
    const r = compareInvoiceSets([inv({ invoice_number: null })], [inv({})], "pdf_spreadsheet", 0.02);
    expect(r.pairs[0].match_basis).toBe("supplier_date_total");
    expect(r.requires_review).toBe(true);
  });
});
