export const STAGES = [
  "DOCUMENT_UPLOAD",
  "DOCUMENT_VALIDATION",
  "DOCUMENT_PARSING",
  "OCR_PROCESSING",
  "AI_EXTRACTION",
  "FINANCIAL_VALIDATION",
  "CROSS_DOCUMENT_VERIFICATION",
  "EMBEDDING_GENERATION",
  "INDEXING",
  "COMPLETION",
] as const;
export type Stage = (typeof STAGES)[number];

export const STAGE_TIMEOUT_MS: Record<Stage, number> = {
  DOCUMENT_UPLOAD: 60_000,
  DOCUMENT_VALIDATION: 120_000,
  DOCUMENT_PARSING: 60 * 60_000,
  OCR_PROCESSING: 4 * 60 * 60_000,
  AI_EXTRACTION: 4 * 60 * 60_000,
  FINANCIAL_VALIDATION: 10 * 60_000,
  CROSS_DOCUMENT_VERIFICATION: 10 * 60_000,
  EMBEDDING_GENERATION: 60 * 60_000,
  INDEXING: 10 * 60_000,
  COMPLETION: 60_000,
};

/** Stages whose failure must not stop the run (search degrades to keyword-only). */
export const NON_CRITICAL_STAGES = new Set<Stage>(["CROSS_DOCUMENT_VERIFICATION", "EMBEDDING_GENERATION"]);

export function nextStage(stage: Stage): Stage | null {
  const i = STAGES.indexOf(stage);
  return i >= 0 && i < STAGES.length - 1 ? STAGES[i + 1] : null;
}

export interface StageJobData {
  documentId: string;
  runId: string;
  stage: Stage;
  mode: "resume" | "full";
}
