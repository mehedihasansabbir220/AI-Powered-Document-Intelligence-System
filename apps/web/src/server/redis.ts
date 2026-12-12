import IORedis from "ioredis";
import { env } from "./env";

const g = globalThis as unknown as { __documindRedis?: IORedis };

/** Shared connection. maxRetriesPerRequest=null is required by BullMQ. */
export function redis(): IORedis {
  if (!g.__documindRedis) {
    g.__documindRedis = new IORedis(env().REDIS_URL, { maxRetriesPerRequest: null, enableReadyCheck: true });
  }
  return g.__documindRedis;
}
