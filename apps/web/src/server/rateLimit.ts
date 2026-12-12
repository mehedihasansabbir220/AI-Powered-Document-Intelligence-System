import { redis } from "./redis";

/** Fixed-window rate limiter in Redis. Fails open if Redis is unreachable (logged). */
export async function rateLimit(key: string, limit: number, windowSeconds: number): Promise<{ allowed: boolean; remaining: number; resetSeconds: number }> {
  const windowId = Math.floor(Date.now() / 1000 / windowSeconds);
  const redisKey = `ratelimit:${key}:${windowId}`;
  try {
    const results = await redis().multi().incr(redisKey).expire(redisKey, windowSeconds + 1).exec();
    const count = Number(results?.[0]?.[1] ?? 0);
    const resetSeconds = windowSeconds - (Math.floor(Date.now() / 1000) % windowSeconds);
    return { allowed: count <= limit, remaining: Math.max(0, limit - count), resetSeconds };
  } catch (err) {
    console.warn("rate limiter unavailable:", (err as Error).message);
    return { allowed: true, remaining: limit, resetSeconds: windowSeconds };
  }
}
