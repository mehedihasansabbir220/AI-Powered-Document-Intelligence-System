import { NextResponse } from "next/server";
import { z } from "zod";
import { query } from "@/server/db";
import { parseQuery, route } from "@/server/http";
import { pipelineQueue } from "@/server/queue";
import { accessFilter } from "@/server/repos/documents";

const schema = z.object({
  status: z.enum(["queued", "running", "completed", "failed", "rate_limited", "skipped", "dead_letter"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  page_size: z.coerce.number().int().min(1).max(100).default(50),
});

export const GET = route({}, async (req, { user }) => {
  const p = parseQuery(req, schema);
  const params: unknown[] = [];
  const access = accessFilter(user, "d", 1);
  params.push(...access.params);
  const where = [access.sql];
  if (p.status) { params.push(p.status); where.push(`j.status = $${params.length}`); }
  params.push(p.page_size, (p.page - 1) * p.page_size);
  const rows = await query(
    `SELECT j.id, j.document_id, j.run_id, j.stage, j.status, j.attempts, j.max_attempts, j.progress_percent, j.error_message,
            j.started_at, j.finished_at, j.created_at, d.original_filename
       FROM processing_jobs j JOIN documents d ON d.id = j.document_id
      WHERE ${where.join(" AND ")} ORDER BY j.created_at DESC, j.stage LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  let queue: Record<string, number> | null = null;
  try {
    queue = await pipelineQueue().getJobCounts("waiting", "active", "delayed", "failed", "completed");
  } catch {
    queue = null;
  }
  return NextResponse.json({ data: rows, queue });
});
