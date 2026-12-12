export type AiErrorKind = "config" | "quota_exhausted" | "rate_limited" | "transient" | "malformed_output" | "blocked" | "fatal";

export class AiProviderError extends Error {
  constructor(
    public readonly kind: AiErrorKind,
    message: string,
    public readonly retryAfterMs: number | null = null,
    public readonly status: number | null = null,
  ) {
    super(message);
    this.name = "AiProviderError";
  }

  /** Whether the job queue may retry automatically (quota exhaustion and config errors must not). */
  get retryable(): boolean {
    return this.kind === "rate_limited" || this.kind === "transient";
  }

  /** Message safe to display to end users (never contains keys or document content). */
  get userMessage(): string {
    switch (this.kind) {
      case "quota_exhausted":
        return "The Gemini free-tier quota is exhausted. Processing was paused and saved; reprocess the document after the quota resets (daily quotas reset at midnight Pacific time).";
      case "rate_limited":
        return "Gemini free-tier rate limit reached. The job will retry with backoff.";
      case "config":
        return this.message;
      case "malformed_output":
        return "The AI response did not match the required schema after bounded retries. The document needs manual review.";
      case "blocked":
        return "Gemini declined to process this content. The document needs manual review.";
      case "transient":
        return "Gemini is temporarily unavailable. The job will retry.";
      default:
        return "AI extraction failed.";
    }
  }
}
