import { UnrecoverableError, type Job } from "bullmq";
import { AiProviderError } from "../ai/errors";
import { audit } from "../audit";
import { one, query } from "../db";
import { EngineError } from "../engineClient";
import { deadLetterQueue, enqueueStage } from "../queue";
import { PROCESSORS, type DocumentRow } from "./processors";
import { NON_CRITICAL_STAGES, STAGE_TIMEOUT_MS, nextStage, type Stage, type StageJobData } from "./stages";

/** Create a new processing run: records DOCUMENT_UPLOAD and enqueues DOCUMENT_VALIDATION. */
export async function startRun(documentId: string, mode: "resume" | "full", actorId: string | null): Promise<string> {
  const runId = crypto.randomUUID();
  await query(
    `INSERT INTO processing_jobs (document_id, run_id, stage, status, attempts, progress_percent, started_at, finished_at)
     VALUES ($1, $2, 'DOCUMENT_UPLOAD', 'completed', 1, 100, now(), now())`,
    [documentId, runId],
  );
  await query(
    `INSERT INTO processing_jobs (document_id, run_id, stage, status) VALUES ($1, $2, 'DOCUMENT_VALIDATION', 'queued')`,
    [documentId, runId],
  );
  await query(
    `UPDATE documents SET status = 'queued', current_stage = 'DOCUMENT_VALIDATION', progress_percent = 0, error_message = NULL,
       metadata = metadata || jsonb_build_object('current_run_id', $2::text) WHERE id = $1`,
    [documentId, runId],
  );
  await enqueueStage({ documentId, runId, stage: "DOCUMENT_VALIDATION", mode });
  await audit({ documentId, actorId, eventType: "run.started", stage: "DOCUMENT_UPLOAD", message: `Processing run started (${mode})`, details: { run_id: runId } });
  return runId;
}

const STAGE_WEIGHT: Partial<Record<Stage, [number, number]>> = {
  DOCUMENT_VALIDATION: [0, 5], DOCUMENT_PARSING: [5, 30], OCR_PROCESSING: [30, 55], AI_EXTRACTION: [55, 80],
  FINANCIAL_VALIDATION: [80, 85], CROSS_DOCUMENT_VERIFICATION: [85, 88], EMBEDDING_GENERATION: [88, 97], INDEXING: [97, 99], COMPLETION: [99, 100],
};

async function isCurrentRun(documentId: string, runId: string): Promise<boolean> {
  const row = await one<{ run: string | null }>("SELECT metadata->>'current_run_id' AS run FROM documents WHERE id = $1", [documentId]);
  return row?.run === runId;
}

export async function processStageJob(job: Job<StageJobData>): Promise<void> {
  const { documentId, runId, stage } = job.data;
  if (stage === "DOCUMENT_UPLOAD") return;
  if (!(await isCurrentRun(documentId, runId))) return; // superseded by a newer run: idempotent no-op

  const existing = await one<{ status: string }>("SELECT status FROM processing_jobs WHERE run_id = $1 AND stage = $2", [runId, stage]);
  if (existing?.status === "completed" || existing?.status === "skipped") return; // already done (duplicate delivery)

  const doc = await one<DocumentRow>("SELECT id, storage_key, file_kind, page_count, status, metadata FROM documents WHERE id = $1", [documentId]);
  if (!doc) throw new UnrecoverableError("document no longer exists");

  await query(
    `INSERT INTO processing_jobs (document_id, run_id, stage, status, queue_job_id, attempts, max_attempts, started_at)
     VALUES ($1,$2,$3,'running',$4,1,$5,now())
     ON CONFLICT (run_id, stage) DO UPDATE SET status = 'running', queue_job_id = EXCLUDED.queue_job_id,
       attempts = processing_jobs.attempts + 1, started_at = coalesce(processing_jobs.started_at, now()), error_message = NULL`,
    [documentId, runId, stage, job.id, job.opts.attempts ?? 3],
  );
  const [lo, hi] = STAGE_WEIGHT[stage] ?? [0, 100];
  await query(`UPDATE documents SET status = 'processing', current_stage = $2, progress_percent = $3 WHERE id = $1`, [documentId, stage, lo]);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`stage ${stage} timed out`)), STAGE_TIMEOUT_MS[stage]);
  const progress = async (percent: number, checkpoint?: Record<string, unknown>) => {
    const p = Math.max(0, Math.min(100, percent));
    await query(
      `UPDATE processing_jobs SET progress_percent = $3, checkpoint = checkpoint || $4::jsonb WHERE run_id = $1 AND stage = $2`,
      [runId, stage, p.toFixed(2), JSON.stringify(checkpoint ?? {})],
    );
    await query(`UPDATE documents SET progress_percent = $2 WHERE id = $1`, [documentId, (lo + ((hi - lo) * p) / 100).toFixed(2)]);
    await job.updateProgress(p);
  };

  try {
    const outcome = await Promise.race([
      PROCESSORS[stage]({ data: job.data, doc, signal: controller.signal, progress }),
      new Promise<never>((_, reject) => controller.signal.addEventListener("abort", () => reject(controller.signal.reason))),
    ]);
    await query(
      `UPDATE processing_jobs SET status = $3, progress_percent = 100, finished_at = now(), checkpoint = checkpoint || $4::jsonb WHERE run_id = $1 AND stage = $2`,
      [runId, stage, outcome.status, JSON.stringify({ message: outcome.message ?? null })],
    );
    await audit({ documentId, eventType: `stage.${outcome.status}`, stage, message: outcome.message ?? `${stage} ${outcome.status}` });

    // A newer run (reprocess) or a cancellation took over while this stage ran: leave the document alone.
    if (!(await isCurrentRun(documentId, runId))) return;

    if (outcome.halt || stage === "COMPLETION") {
      const status = outcome.documentStatus ?? "completed";
      await query(
        `UPDATE documents SET status = $2, current_stage = $3, progress_percent = 100, processed_at = now() WHERE id = $1`,
        [documentId, status, stage],
      );
      await audit({ documentId, eventType: "run.finished", stage, message: `Processing finished: ${status}`, details: { run_id: runId } });
      return;
    }
    await advance(job.data);
  } catch (err) {
    await handleFailure(job, err);
  } finally {
    clearTimeout(timer);
  }
}

async function advance(data: StageJobData): Promise<void> {
  const next = nextStage(data.stage);
  if (!next) return;
  await query(
    `INSERT INTO processing_jobs (document_id, run_id, stage, status) VALUES ($1,$2,$3,'queued') ON CONFLICT (run_id, stage) DO NOTHING`,
    [data.documentId, data.runId, next],
  );
  await enqueueStage({ ...data, stage: next });
}

async function handleFailure(job: Job<StageJobData>, err: unknown): Promise<void> {
  const { documentId, runId, stage } = job.data;
  const message = err instanceof AiProviderError ? err.userMessage : (err as Error)?.message ?? String(err);
  const safeMessage = message.slice(0, 1000);

  const attemptsAllowed = job.opts.attempts ?? 3;
  const lastAttempt = job.attemptsMade + 1 >= attemptsAllowed;

  if (err instanceof AiProviderError && (!err.retryable || lastAttempt)) {
    // Free-tier quota exhausted, or rate limit persisting after bounded retries:
    // pause the run with checkpoints saved; the user reprocesses later. No aggressive retry.
    if (err.kind === "quota_exhausted" || err.kind === "rate_limited") {
      await query(`UPDATE processing_jobs SET status = 'rate_limited', error_message = $3, finished_at = now() WHERE run_id = $1 AND stage = $2`, [runId, stage, safeMessage]);
      await query(`UPDATE documents SET status = 'rate_limited', error_message = $2 WHERE id = $1`, [documentId, safeMessage]);
      await audit({ documentId, eventType: "ai.quota_exhausted", stage, message: safeMessage });
      throw new UnrecoverableError(safeMessage);
    }
    // Config / malformed output / blocked / persistent outage: extraction is impossible for now.
    // Continue the pipeline so parsed text stays searchable; COMPLETION routes the document to review.
    await query(`UPDATE processing_jobs SET status = 'failed', error_message = $3, finished_at = now() WHERE run_id = $1 AND stage = $2`, [runId, stage, safeMessage]);
    await query(`UPDATE documents SET error_message = $2 WHERE id = $1`, [documentId, safeMessage]);
    await audit({ documentId, eventType: `ai.${err.kind}`, stage, message: safeMessage });
    await advance(job.data);
    return;
  }

  const retryable =
    err instanceof AiProviderError ? err.retryable : err instanceof EngineError ? err.retryable : !(err instanceof UnrecoverableError);
  const finalAttempt = !retryable || lastAttempt;

  if (!finalAttempt) {
    await query(`UPDATE processing_jobs SET status = 'queued', error_message = $3 WHERE run_id = $1 AND stage = $2`, [runId, stage, safeMessage]);
    await audit({ documentId, eventType: "stage.retry", stage, message: `Attempt ${job.attemptsMade + 1} failed; retrying`, details: { error: safeMessage } });
    throw err instanceof Error ? err : new Error(safeMessage);
  }

  if (NON_CRITICAL_STAGES.has(stage)) {
    await query(`UPDATE processing_jobs SET status = 'failed', error_message = $3, finished_at = now() WHERE run_id = $1 AND stage = $2`, [runId, stage, safeMessage]);
    await audit({ documentId, eventType: "stage.failed_non_critical", stage, message: safeMessage });
    await advance(job.data);
    return;
  }

  await query(`UPDATE processing_jobs SET status = 'dead_letter', error_message = $3, finished_at = now() WHERE run_id = $1 AND stage = $2`, [runId, stage, safeMessage]);
  await query(`UPDATE documents SET status = 'failed', error_message = $2 WHERE id = $1`, [documentId, `${stage}: ${safeMessage}`]);
  await deadLetterQueue().add(`${stage}`, { ...job.data, error: safeMessage, failedAt: new Date().toISOString() }, { jobId: `dlq__${runId}__${stage}` });
  await audit({ documentId, eventType: "stage.dead_letter", stage, message: safeMessage });
  throw new UnrecoverableError(safeMessage);
}
