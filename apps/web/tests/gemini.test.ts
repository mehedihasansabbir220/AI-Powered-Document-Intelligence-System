import { describe, expect, it, vi } from "vitest";
import { AiProviderError } from "@/server/ai/errors";
import { assertFreeTierConfig, classifyHttpError, GeminiProvider } from "@/server/ai/gemini";

const validInvoice = {
  invoice_number: "INV-1", invoice_date: "2026-11-15", supplier_name: "Northwind", customer_name: null,
  subtotal: 100, tax: 10, discount: null, shipping: null, other_charges: null, total: 110, currency: "USD",
  line_items: [{ description: "Item", quantity: 1, unit_price: 100, amount: 100, source_page: 1 }],
  source_pages: [1], evidence: [{ field: "total", page: 1, text: "Total 110.00", confidence: 0.95 }],
  missing_fields: ["customer_name"], uncertain_fields: [], conflicts: [],
};

const ok = (payload: unknown) =>
  new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] }, finishReason: "STOP" }] }), { status: 200 });

const cfg = (fetchImpl: typeof fetch) => ({
  apiKey: "test-key", model: "gemini-3.5-flash-lite", freeTierOnly: true, freeTierModels: ["gemini-3.5-flash-lite"],
  timeoutMs: 5000, minIntervalMs: 0, fetchImpl, baseUrl: "http://gemini.test",
});

describe("Gemini provider", () => {
  it("refuses non-allow-listed models and disabled free-tier guard", () => {
    expect(() => assertFreeTierConfig({ apiKey: "k", model: "gemini-4-argon", freeTierOnly: true, freeTierModels: ["gemini-3.5-flash-lite"] })).toThrow(/not in GEMINI_FREE_TIER_MODELS/);
    expect(() => assertFreeTierConfig({ apiKey: "k", model: "gemini-3.5-flash-lite", freeTierOnly: false, freeTierModels: ["gemini-3.5-flash-lite"] })).toThrow(/must be true/);
    expect(() => assertFreeTierConfig({ apiKey: "", model: "m", freeTierOnly: true, freeTierModels: ["m"] })).toThrow(/GEMINI_API_KEY/);
  });

  it("returns schema-validated output and sends the key only in a header", async () => {
    const fetchImpl = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => ok({ invoices: [validInvoice] }));
    const out = await new GeminiProvider(cfg(fetchImpl as unknown as typeof fetch)).extractInvoices([{ page_number: 1, text: "Invoice INV-1" }]);
    expect(out.result.invoices[0].total).toBe(110);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(String(url)).not.toContain("test-key");
    expect((init!.headers as Record<string, string>)["x-goog-api-key"]).toBe("test-key");
    const body = JSON.parse(String(init!.body));
    expect(body.generationConfig.responseMimeType).toBe("application/json");
    expect(body.generationConfig.temperature).toBe(0);
  });

  it("repairs malformed output within a bounded number of attempts", async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(ok({ invoices: [{ ...validInvoice, invoice_date: "15/11/2026" }] }))
      .mockResolvedValueOnce(ok({ invoices: [validInvoice] }));
    const out = await new GeminiProvider(cfg(fetchImpl)).extractInvoices([{ page_number: 1, text: "x" }]);
    expect(out.attempts).toBe(2);

    const alwaysBad = vi.fn(async () => ok({ invoices: [{ total: "abc" }] }));
    await expect(new GeminiProvider(cfg(alwaysBad as unknown as typeof fetch)).extractInvoices([{ page_number: 1, text: "x" }])).rejects.toMatchObject({ kind: "malformed_output" });
    expect(alwaysBad).toHaveBeenCalledTimes(2);
  });

  it("classifies free-tier quota exhaustion as non-retryable", async () => {
    const quota = {
      error: {
        code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exceeded",
        details: [
          { "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: "41s" },
        ],
      },
    };
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify(quota), { status: 429 }));
    const err = (await new GeminiProvider(cfg(fetchImpl as unknown as typeof fetch)).extractInvoices([{ page_number: 1, text: "x" }]).catch((e) => e)) as AiProviderError;
    expect(err.kind).toBe("quota_exhausted");
    expect(err.retryable).toBe(false);
    expect(err.userMessage).toMatch(/quota is exhausted/);
    expect(fetchImpl).toHaveBeenCalledTimes(1); // no aggressive retry
  });

  it("waits out a per-minute 429 using the server's retryDelay, with bounded retries", async () => {
    const rpm = () => new Response(JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "rate",
      details: [{ violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] }, { retryDelay: "0.05s" }] } }), { status: 429 });
    const once = vi.fn().mockResolvedValueOnce(rpm()).mockResolvedValueOnce(ok({ invoices: [validInvoice] }));
    const started = Date.now();
    const out = await new GeminiProvider(cfg(once as unknown as typeof fetch)).extractInvoices([{ page_number: 1, text: "x" }]);
    expect(out.result.invoices).toHaveLength(1);
    expect(once).toHaveBeenCalledTimes(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45); // honoured retryDelay

    const always = vi.fn(async () => rpm());
    const err = await new GeminiProvider({ ...cfg(always as unknown as typeof fetch), rateLimitRetries: 2 }).extractInvoices([{ page_number: 1, text: "x" }]).catch((e) => e);
    expect(err).toMatchObject({ kind: "rate_limited" });
    expect(always).toHaveBeenCalledTimes(3); // 1 + 2 retries, then the job-level backoff takes over
  });

  it("classifies per-minute 429, 5xx and timeouts as retryable", async () => {
    const rpm = classifyHttpError(429, { error: { details: [{ violations: [{ quotaId: "GenerateRequestsPerMinutePerProjectPerModel-FreeTier" }] }, { retryDelay: "12s" }] } });
    expect(rpm).toMatchObject({ kind: "rate_limited", retryAfterMs: 12000 });
    expect(classifyHttpError(503, null).kind).toBe("transient");
    expect(classifyHttpError(403, null).kind).toBe("config");

    const slow = vi.fn((_u: unknown, init: RequestInit) => new Promise<Response>((_, rej) => init.signal!.addEventListener("abort", () => rej(Object.assign(new Error("t"), { name: "TimeoutError" })))));
    const err = await new GeminiProvider({ ...cfg(slow as unknown as typeof fetch), timeoutMs: 50 }).extractInvoices([{ page_number: 1, text: "x" }]).catch((e) => e);
    expect(err).toMatchObject({ kind: "transient" });
  });
});
