// Loads the repo-root .env for standalone scripts and the worker (Next.js loads it itself).
import fs from "node:fs";
import path from "node:path";

const candidates = [path.resolve(process.cwd(), ".env"), path.resolve(process.cwd(), "..", "..", ".env")];
for (const file of candidates) {
  if (!fs.existsSync(file)) continue;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m) continue;
    const [, key, raw] = m;
    if (process.env[key] !== undefined) continue;
    process.env[key] = raw.replace(/^["']|["']$/g, "");
  }
  break;
}
