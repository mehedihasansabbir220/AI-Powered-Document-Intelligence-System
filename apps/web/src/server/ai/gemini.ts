import { AiProviderError } from "./errors";
import { buildExtractionUserPrompt, EXTRACTION_PROMPT_VERSION, EXTRACTION_SYSTEM_PROMPT, REPAIR_PROMPT } from "./prompts";
import type { ExtractionOutput, ExtractionPage, InvoiceExtractionProvider } from "./provider";
import { extractionResultSchema, geminiResponseSchema } from "./schema";

export interface GeminiConfig {
  apiKey: string;
  model: string;
  freeTierOnly: boolean;
  freeTierModels: string[];
  timeoutMs: number;
  minIntervalMs: number;
  maxRepairAttempts?: number;
  fetchImpl?: typeof fetch;
  baseUrl?: string;
}

const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta";

/** Enforce the zero-paid-AI policy before any network call. */
export function assertFreeTierConfig(cfg: Pick<GeminiConfig, "apiKey" | "model" | "freeTierOnly" | "freeTierModels">): void {
  if (!cfg.apiKey) throw new AiProviderError("config", "GEMINI_API_KEY is not configured. AI extraction is disabled.");
  if (!cfg.model) throw new AiProviderError("config", "GEMINI_MODEL is not configured. Choose a free-tier model (see docs/TECHNICAL_DECISIONS.md).");
  if (!cfg.freeTierOnly) {
    throw new AiProviderError("config", "GEMINI_FREE_TIER_ONLY must be true. This project refuses to run against paid tiers.");
  }
  if (!cfg.freeTierModels.includes(cfg.model)) {
    throw new AiProviderError(
      "config",
      `Model "${cfg.model}" is not in GEMINI_FREE_TIER_MODELS (${cfg.freeTierModels.join(", ")}). Refusing to call a model that may be billed.`,
    );
  }
}

interface GoogleErrorBody {
  error?: { code?: number; message?: string; status?: string; details?: { "@type"?: string; retryDelay?: string; violations?: { quotaId?: string }[] }[] };
}

export function classifyHttpError(status: number, body: GoogleErrorBody | null): AiProviderError {
  const details = body?.error?.details ?? [];
  const retryDelay = details.find((d) => d.retryDelay)?.retryDelay;
  const retryAfterMs = retryDelay ? Math.ceil(parseFloat(retryDelay) * 1000) : null;
  const quotaIds = details.flatMap((d) => d.violations ?? []).map((v) => v.quotaId ?? "");
  const message = `Gemini HTTP ${status}${body?.error?.status ? ` ${body.error.status}` : ""}`;
  if (status === 429) {
    const daily = quotaIds.some((q) => /PerDay/i.test(q));
    const zeroLimit = /limit:\s*0\b/.test(body?.error?.message ?? "");
    if (daily || zeroLimit) return new AiProviderError("quota_exhausted", `${message}: free-tier quota exhausted`, retryAfterMs, status);
    return new AiProviderError("rate_limited", `${message}: rate limited`, retryAfterMs ?? 30_000, status);
  }
  if (status === 400 && /API key|billing|FAILED_PRECONDITION/i.test(body?.error?.message ?? "")) {
    return new AiProviderError("config", `${message}: ${body?.error?.message?.slice(0, 200)}`, null, status);
  }
  if (status === 401 || status === 403) return new AiProviderError("config", `${message}: API key rejected or lacks permission`, null, status);
  if (status === 404) return new AiProviderError("config", `${message}: model not found`, null, status);
  if (status >= 500 || status === 408) return new AiProviderError("transient", message, null, status);
  return new AiProviderError("fatal", `${message}: ${body?.error?.message?.slice(0, 200) ?? "request rejected"}`, null, status);
}

let lastCallAt = 0;

export class GeminiProvider implements InvoiceExtractionProvider {
  readonly name = "gemini";
  readonly model: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly cfg: GeminiConfig) {
    assertFreeTierConfig(cfg);
    this.model = cfg.model;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  async extractInvoices(pages: ExtractionPage[], signal?: AbortSignal): Promise<ExtractionOutput> {
    const maxRepairs = this.cfg.maxRepairAttempts ?? 1;
    const contents: { role: "user" | "model"; parts: { text: string }[] }[] = [
      { role: "user", parts: [{ text: buildExtractionUserPrompt(pages) }] },
    ];
    let lastRaw: unknown = null;
    for (let attempt = 1; attempt <= maxRepairs + 1; attempt++) {
      const { text, raw } = await this.generate(contents, signal);
      lastRaw = raw;
      let parsedJson: unknown;
      let issues: string;
      try {
        parsedJson = JSON.parse(text);
        const validated = extractionResultSchema.safeParse(parsedJson);
        if (validated.success) {
          return { result: validated.data, rawResponse: raw, model: this.model, promptVersion: EXTRACTION_PROMPT_VERSION, attempts: attempt };
        }
        issues = validated.error.issues.slice(0, 10).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
      } catch {
        issues = "response was not valid JSON";
      }
      contents.push({ role: "model", parts: [{ text: text.slice(0, 20_000) }] }, { role: "user", parts: [{ text: REPAIR_PROMPT + issues }] });
    }
    throw Object.assign(new AiProviderError("malformed_output", "Gemini output failed schema validation after bounded retries"), { rawResponse: lastRaw });
  }

  private async throttle(): Promise<void> {
    const wait = lastCallAt + this.cfg.minIntervalMs - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCallAt = Date.now();
  }

  private async generate(contents: unknown[], signal?: AbortSignal): Promise<{ text: string; raw: unknown }> {
    await this.throttle();
    const timeout = AbortSignal.timeout(this.cfg.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.baseUrl ?? GEMINI_BASE_URL}/models/${encodeURIComponent(this.model)}:generateContent`, {
        method: "POST",
        // Key is sent in a header, never in the URL, so it cannot leak into access logs.
        headers: { "content-type": "application/json", "x-goog-api-key": this.cfg.apiKey },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: EXTRACTION_SYSTEM_PROMPT }] },
          contents,
          generationConfig: {
            temperature: 0,
            responseMimeType: "application/json",
            responseSchema: geminiResponseSchema,
          },
        }),
        signal: combined,
      });
    } catch (err) {
      const name = (err as Error).name;
      if (name === "TimeoutError" || name === "AbortError") throw new AiProviderError("transient", "Gemini request timed out");
      throw new AiProviderError("transient", `Gemini network error: ${(err as Error).message.slice(0, 200)}`);
    }
    const body = (await res.json().catch(() => null)) as (GoogleErrorBody & GeminiResponse) | null;
    if (!res.ok) throw classifyHttpError(res.status, body);

    const candidate = body?.candidates?.[0];
    if (body?.promptFeedback?.blockReason || candidate?.finishReason === "SAFETY" || candidate?.finishReason === "PROHIBITED_CONTENT") {
      throw new AiProviderError("blocked", "Gemini blocked the request");
    }
    const text = candidate?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
    if (!text) throw new AiProviderError("malformed_output", `Gemini returned no content (finishReason=${candidate?.finishReason ?? "unknown"})`);
    return { text, raw: { candidates: body?.candidates, usageMetadata: body?.usageMetadata, modelVersion: body?.modelVersion } };
  }
}

interface GeminiResponse {
  candidates?: { content?: { parts?: { text?: string }[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: unknown;
  modelVersion?: string;
}
