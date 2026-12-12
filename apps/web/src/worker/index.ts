import "../../scripts/load-env";
import { Worker } from "bullmq";
import { env } from "../server/env";
import { processStageJob } from "../server/pipeline/runner";
import type { StageJobData } from "../server/pipeline/stages";
import { PIPELINE_QUEUE, queuePrefix } from "../server/queue";
import { redis } from "../server/redis";
import { pool } from "../server/db";

const worker = new Worker<StageJobData>(PIPELINE_QUEUE, processStageJob, {
  connection: redis(),
  prefix: queuePrefix(),
  concurrency: env().WORKER_CONCURRENCY,
  lockDuration: 120_000, // long OCR batches; lock is renewed automatically while the job runs
  stalledInterval: 60_000,
  maxStalledCount: 2,
});

worker.on("ready", () => console.log(`[worker] listening on ${PIPELINE_QUEUE} (concurrency ${env().WORKER_CONCURRENCY})`));
worker.on("completed", (job) => console.log(`[worker] ${job.data.stage} ok doc=${job.data.documentId}`));
worker.on("failed", (job, err) => console.warn(`[worker] ${job?.data.stage} failed doc=${job?.data.documentId} attempt=${job?.attemptsMade}: ${err.message}`));
worker.on("error", (err) => console.error("[worker] error", err.message));

async function shutdown(signal: string) {
  console.log(`[worker] ${signal} received, draining...`);
  await worker.close();
  await pool().end();
  redis().disconnect();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
