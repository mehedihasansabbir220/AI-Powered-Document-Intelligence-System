import { NextResponse } from "next/server";
import { query } from "@/server/db";
import { route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";

export const GET = route<{ id: string }>({}, async (_req, { user, params }) => {
  const doc = await getAccessibleDocument(user, uuidParam(params.id));
  const runId = (doc.metadata as { current_run_id?: string }).current_run_id ?? null;
  const stages = runId
    ? await query(
        `SELECT id, stage, status, attempts, progress_percent, error_message, checkpoint, started_at, finished_at
           FROM processing_jobs WHERE run_id = $1 ORDER BY created_at`,
        [runId],
      )
    : [];
  return NextResponse.json({
    document_id: doc.id,
    status: doc.status,
    current_stage: doc.current_stage,
    progress_percent: Number(doc.progress_percent),
    page_count: doc.page_count,
    pages_completed: doc.pages_completed,
    pages_failed: doc.pages_failed,
    error_message: doc.error_message,
    run_id: runId,
    stages,
  });
});
