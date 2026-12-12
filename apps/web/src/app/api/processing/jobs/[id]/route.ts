import { NextResponse } from "next/server";
import { one } from "@/server/db";
import { notFound, route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";

export const GET = route<{ id: string }>({}, async (_req, { user, params }) => {
  const job = await one<{ document_id: string }>(
    `SELECT id, document_id, run_id, stage, status, queue_job_id, attempts, max_attempts, progress_percent, checkpoint,
            error_message, started_at, finished_at, created_at, updated_at
       FROM processing_jobs WHERE id = $1`,
    [uuidParam(params.id)],
  );
  if (!job) throw notFound("Job");
  await getAccessibleDocument(user, job.document_id);
  return NextResponse.json({ job });
});
