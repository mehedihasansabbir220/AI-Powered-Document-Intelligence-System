import { NextResponse } from "next/server";
import { pool } from "@/server/db";
import { redis } from "@/server/redis";

export async function GET() {
  const checks: Record<string, string> = {};
  try {
    await pool().query("SELECT 1");
    checks.database = "ok";
  } catch {
    checks.database = "error";
  }
  try {
    checks.redis = (await redis().ping()) === "PONG" ? "ok" : "error";
  } catch {
    checks.redis = "error";
  }
  const ok = Object.values(checks).every((v) => v === "ok");
  return NextResponse.json({ status: ok ? "ok" : "degraded", service: "documind-web", checks, timestamp: new Date().toISOString() }, { status: ok ? 200 : 503 });
}
