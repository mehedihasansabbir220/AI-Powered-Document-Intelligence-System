import { describe, expect, it } from "vitest";
import { parseNaturalQuery } from "@/server/search/nlQuery";

describe("natural-language query parsing", () => {
  it("parses the reference example", () => {
    const q = parseNaturalQuery("Find invoices from ABC Technologies where the total is above 5000 dollars.");
    expect(q).toMatchObject({ supplier: "ABC Technologies", minTotal: 5000, currency: "USD" });
  });

  it("parses ranges, months, currencies and review status", () => {
    expect(parseNaturalQuery("invoices between 1,000 and 2,500 EUR in November 2026 needing review")).toMatchObject({
      minTotal: 1000, maxTotal: 2500, currency: "EUR", dateFrom: "2026-11-01", dateTo: "2026-11-30", status: "needs_review",
    });
    expect(parseNaturalQuery("under 10k from Globex")).toMatchObject({ maxTotal: 10000, supplier: "Globex" });
    expect(parseNaturalQuery("invoice number INV-2026-001").invoiceNumber).toBe("INV-2026-001");
  });

  it("keeps the remaining free text for semantic ranking", () => {
    expect(parseNaturalQuery("cloud hosting services above 500").text).toBe("cloud hosting services");
  });
});
