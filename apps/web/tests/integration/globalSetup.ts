import { execFileSync } from "node:child_process";
import path from "node:path";
import pg from "pg";

export default async function setup() {
  await import("../../scripts/load-env");
  const admin = new URL(process.env.DATABASE_URL!);
  admin.pathname = "/postgres";
  const client = new pg.Client({ connectionString: admin.toString() });
  await client.connect();
  await client.query("DROP DATABASE IF EXISTS documind_test WITH (FORCE)");
  await client.query("CREATE DATABASE documind_test");
  await client.end();
  const testUrl = new URL(process.env.DATABASE_URL!);
  testUrl.pathname = "/documind_test";
  execFileSync("npx", ["tsx", path.resolve(__dirname, "../../scripts/migrate.ts")], {
    env: { ...process.env, DATABASE_URL: testUrl.toString() },
    stdio: "inherit",
  });
}
