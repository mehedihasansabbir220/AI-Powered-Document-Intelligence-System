import path from "node:path";
import { z } from "zod";
import { loadRootEnv } from "./loadRootEnv";

const bool = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  DATABASE_URL: z.string().url(),
  REDIS_URL: z.string().url(),
  DOCUMENT_ENGINE_URL: z.string().url().default("http://localhost:8000"),
  // Empty means "not configured".
  DOCUMENT_ENGINE_TOKEN: z.preprocess((v) => (v === "" ? undefined : v), z.string().min(16).optional()),
  UPLOAD_DIR: z.string().default("./uploads"),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().max(2048).default(100),

  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().optional().default(""),
  GEMINI_FREE_TIER_ONLY: bool.default("true"),
  GEMINI_FREE_TIER_MODELS: z
    .string()
    .default("gemini-3.5-flash-lite,gemini-3.1-flash-lite,gemini-2.5-flash-lite"),
  GEMINI_TIMEOUT_MS: z.coerce.number().int().positive().default(60_000),
  GEMINI_MAX_PAGES_PER_REQUEST: z.coerce.number().int().min(1).max(50).default(6),
  GEMINI_MAX_CHARS_PER_REQUEST: z.coerce.number().int().min(1000).default(40_000),
  GEMINI_MIN_INTERVAL_MS: z.coerce.number().int().min(0).default(4_000),

  PAGE_BATCH_SIZE: z.coerce.number().int().min(1).max(200).default(25),
  PAGE_BATCH_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  OCR_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(4),
  WORKER_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  AMOUNT_TOLERANCE: z.coerce.number().min(0).default(0.02),
  API_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  UPLOAD_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(30),
});

export type Env = z.infer<typeof schema>;

let cached: Env | null = null;

export function env(): Env {
  if (cached) return cached;
  loadRootEnv();
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
    throw new Error(`Invalid environment configuration: ${issues}`);
  }
  cached = parsed.data;
  return cached;
}

/** Absolute, private upload directory (never under /public). */
export function uploadRoot(): string {
  const dir = env().UPLOAD_DIR;
  return path.isAbsolute(dir) ? dir : path.resolve(repoRoot(), dir);
}

export function repoRoot(): string {
  // apps/web is the Next.js cwd; the repo root is two levels up.
  const cwd = process.cwd();
  return cwd.endsWith(path.join("apps", "web")) ? path.resolve(cwd, "..", "..") : cwd;
}
