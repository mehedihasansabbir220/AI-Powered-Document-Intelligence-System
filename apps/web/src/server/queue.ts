import { Queue } from "bullmq";
import { redis } from "./redis";
import type { StageJobData } from "./pipeline/stages";

export const PIPELINE_QUEUE = "documind-pipeline";
export const DEAD_LETTER_QUEUE = "documind-dead-letter";

export const queuePrefix = () => process.env.QUEUE_PREFIX || "documind";

const g = globalThis as unknown as { __pipelineQueue?: Queue<StageJobData>; __dlq?: Queue };

export function pipelineQueue(): Queue<StageJobData> {
  g.__pipelineQueue ??= new Queue<StageJobData>(PIPELINE_QUEUE, {
    connection: redis(),
    prefix: queuePrefix(),
    defaultJobOptions: {
      attempts: 3,
      backoff: { type: "exponential", delay: 10_000 },
      removeOnComplete: { age: 7 * 24 * 3600, count: 5000 },
      removeOnFail: { age: 30 * 24 * 3600 },
    },
  });
  return g.__pipelineQueue;
}

export function deadLetterQueue(): Queue {
  g.__dlq ??= new Queue(DEAD_LETTER_QUEUE, { connection: redis(), prefix: queuePrefix() });
  return g.__dlq;
}

/** Job ids are deterministic per (run, stage) so the same stage can never be enqueued twice. */
export async function enqueueStage(data: StageJobData, delayMs = 0): Promise<string> {
  const jobId = `${data.runId}__${data.stage}`;
  const job = await pipelineQueue().add(data.stage, data, { jobId, delay: delayMs });
  return job.id ?? jobId;
}
