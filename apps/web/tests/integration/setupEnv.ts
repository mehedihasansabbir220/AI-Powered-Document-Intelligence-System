import "../../scripts/load-env";
import os from "node:os";
import path from "node:path";

// Isolated test database, Redis queue prefix and upload directory.
const base = new URL(process.env.DATABASE_URL!);
base.pathname = "/documind_test";
process.env.DATABASE_URL = base.toString();
process.env.QUEUE_PREFIX = "documind-test";
process.env.UPLOAD_DIR = path.join(os.tmpdir(), "documind-it-uploads");
process.env.GEMINI_MIN_INTERVAL_MS = "0";
process.env.API_RATE_LIMIT_PER_MINUTE = "10000";
process.env.UPLOAD_RATE_LIMIT_PER_MINUTE = "10000";
// NODE_ENV is set to "test" by vitest.
