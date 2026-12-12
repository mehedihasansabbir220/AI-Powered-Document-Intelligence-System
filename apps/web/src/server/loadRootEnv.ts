import fs from "node:fs";
import path from "node:path";

/**
 * Loads the repository-root .env (shared by web, worker and engine) into process.env.
 * Existing variables always win, so real environment variables override the file.
 * Next.js only reads .env files from apps/web, hence this explicit loader.
 */
export function loadRootEnv(): string | null {
  const candidates = [path.resolve(process.cwd(), ".env"), path.resolve(process.cwd(), "..", "..", ".env")];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (!m || line.trimStart().startsWith("#")) continue;
      const [, key, raw] = m;
      if (process.env[key] !== undefined && process.env[key] !== "") continue;
      process.env[key] = raw.replace(/^(["'])(.*)\1$/, "$2");
    }
    return file;
  }
  return null;
}
