import { env } from "../env";
import { GeminiProvider } from "./gemini";
import type { InvoiceExtractionProvider } from "./provider";

/** The only AI provider. There is deliberately no fallback to any other (paid) provider. */
export function createExtractionProvider(): InvoiceExtractionProvider {
  const e = env();
  return new GeminiProvider({
    apiKey: e.GEMINI_API_KEY,
    model: e.GEMINI_MODEL,
    freeTierOnly: e.GEMINI_FREE_TIER_ONLY,
    freeTierModels: e.GEMINI_FREE_TIER_MODELS.split(",").map((s) => s.trim()).filter(Boolean),
    timeoutMs: e.GEMINI_TIMEOUT_MS,
    minIntervalMs: e.GEMINI_MIN_INTERVAL_MS,
  });
}
