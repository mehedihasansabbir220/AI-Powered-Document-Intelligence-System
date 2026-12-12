import { describe, expect, it } from "vitest";
import { duplicateKey } from "@/server/validation/duplicates";
import { normalizeInvoiceNumber, normalizeSupplier } from "@/server/validation/normalize";

describe("duplicate detection keys", () => {
  const inv = { supplier_name: "ABC Technologies Ltd.", invoice_number: "INV-2026-001", invoice_date: "2026-12-01", currency: "USD", total: "1150.00" };

  it("normalizes supplier and invoice number", () => {
    expect(normalizeSupplier("ABC Technologies, Ltd.")).toBe("abc technologies");
    expect(normalizeSupplier("ABC TECHNOLOGIES LIMITED")).toBe("abc technologies");
    expect(normalizeInvoiceNumber("Invoice No: inv-2026/001")).toBe("INV2026001");
    expect(normalizeInvoiceNumber("INV 2026 001")).toBe("INV2026001");
  });

  it("produces equal keys for formatting variants", () => {
    expect(duplicateKey(inv)).toBe(duplicateKey({ ...inv, supplier_name: "abc technologies limited", invoice_number: "inv 2026-001", total: 1150 }));
  });

  it("differs when any material field differs", () => {
    const k = duplicateKey(inv);
    expect(duplicateKey({ ...inv, total: "1150.50" })).not.toBe(k);
    expect(duplicateKey({ ...inv, currency: "EUR" })).not.toBe(k);
    expect(duplicateKey({ ...inv, invoice_date: "2026-12-02" })).not.toBe(k);
  });

  it("never keys incomplete invoices", () => {
    expect(duplicateKey({ ...inv, invoice_number: null })).toBeNull();
    expect(duplicateKey({ ...inv, currency: null })).toBeNull();
  });
});
