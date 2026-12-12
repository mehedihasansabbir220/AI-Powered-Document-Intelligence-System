import { NextResponse } from "next/server";
import { z } from "zod";
import { HttpError, parseJson, route, uuidParam } from "@/server/http";
import { startRun } from "@/server/pipeline/runner";
import { getAccessibleDocument } from "@/server/repos/documents";

const schema = z.object({ mode: z.enum(["resume", "full"]).default("resume") });

/**
 * Starts a new processing run. "resume" reuses parsed pages and saved AI checkpoints
 * (e.g. after the Gemini free quota resets); "full" re-extracts everything.
 */
export const POST = route<{ id: string }>({ role: "reviewer" }, async (req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const { mode } = await parseJson(req, schema.or(z.object({}).transform(() => ({ mode: "resume" as const }))));
  if (doc.status === "processing" || doc.status === "queued") {
    throw new HttpError(409, "already_processing", "Document is already being processed");
  }
  const runId = await startRun(doc.id, mode, user.id);
  return NextResponse.json({ document_id: doc.id, run_id: runId, mode, status: "queued" }, { status: 202 });
});
