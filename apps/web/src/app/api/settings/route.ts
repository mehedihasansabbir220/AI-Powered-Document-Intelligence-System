import { NextResponse } from "next/server";
import { env } from "@/server/env";
import { route } from "@/server/http";

/** Non-secret configuration status. API keys are never returned, only whether they are set. */
export const GET = route({}, async () => {
  const e = env();
  const allowlist = e.GEMINI_FREE_TIER_MODELS.split(",").map((s) => s.trim()).filter(Boolean);
  let engineOk = false;
  try {
    engineOk = (await fetch(`${e.DOCUMENT_ENGINE_URL}/health`, { signal: AbortSignal.timeout(3000) })).ok;
  } catch {
    engineOk = false;
  }
  return NextResponse.json({
    ai: {
      provider: "Google Gemini API (AI Studio)",
      model: e.GEMINI_MODEL || null,
      api_key_configured: Boolean(e.GEMINI_API_KEY),
      free_tier_only: e.GEMINI_FREE_TIER_ONLY,
      free_tier_allowlist: allowlist,
      model_allowed: Boolean(e.GEMINI_MODEL) && allowlist.includes(e.GEMINI_MODEL),
      max_pages_per_request: e.GEMINI_MAX_PAGES_PER_REQUEST,
      min_interval_ms: e.GEMINI_MIN_INTERVAL_MS,
    },
    processing: {
      page_batch_size: e.PAGE_BATCH_SIZE,
      page_batch_concurrency: e.PAGE_BATCH_CONCURRENCY,
      ocr_batch_size: e.OCR_BATCH_SIZE,
      worker_concurrency: e.WORKER_CONCURRENCY,
      amount_tolerance: e.AMOUNT_TOLERANCE,
      max_upload_mb: e.MAX_UPLOAD_MB,
    },
    services: { document_engine: engineOk ? "ok" : "unreachable" },
    embeddings: { provider: "local (fastembed, ONNX Runtime)", model: process.env.EMBEDDING_MODEL ?? "BAAI/bge-small-en-v1.5", dimensions: 384 },
  });
});
