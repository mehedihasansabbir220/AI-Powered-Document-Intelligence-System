import { NextResponse } from "next/server";
import { z } from "zod";
import { one } from "@/server/db";
import { badRequest, HttpError, route, uuidParam } from "@/server/http";
import { startRun } from "@/server/pipeline/runner";
import { getAccessibleDocument } from "@/server/repos/documents";

const schema = z.object({ mode: z.enum(["resume", "full"]).default("resume") }).strict();

/**
 * Starts a new processing run. "resume" reuses parsed pages and saved AI checkpoints
 * (e.g. after the Gemini free quota resets); "full" re-extracts everything.
 */
export const POST = route<{ id: string }>({ role: "reviewer" }, async (req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const raw = await req.text();
  let body: unknown = {};
  if (raw.trim()) {
    try {
      body = JSON.parse(raw);
    } catch {
      throw badRequest("Request body must be valid JSON");
    }
  }
  const { mode } = schema.parse(body);
  // Atomic claim: only one concurrent reprocess request can start a run.
  const claimed = await one<{ id: string }>(
    `UPDATE documents SET status = 'queued' WHERE id = $1 AND status NOT IN ('queued', 'processing') RETURNING id`,
    [doc.id],
  );
  if (!claimed) throw new HttpError(409, "already_processing", "Document is already being processed");
  const runId = await startRun(doc.id, mode, user.id);
  return NextResponse.json({ document_id: doc.id, run_id: runId, mode, status: "queued" }, { status: 202 });
});
