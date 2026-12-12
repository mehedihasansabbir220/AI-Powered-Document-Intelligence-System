import type { SessionUser } from "../auth/session";
import { one } from "../db";
import { notFound } from "../http";

/**
 * Restricted document access: admins and reviewers see all documents,
 * viewers only the documents they uploaded.
 */
export function accessFilter(user: SessionUser, alias = "d", paramIndex: number): { sql: string; params: unknown[] } {
  if (user.role === "admin" || user.role === "reviewer") return { sql: "TRUE", params: [] };
  return { sql: `${alias}.owner_id = $${paramIndex}`, params: [user.id] };
}

export interface DocumentRecord {
  id: string;
  owner_id: string;
  original_filename: string;
  storage_key: string;
  mime_type: string;
  file_kind: string;
  size_bytes: number;
  sha256: string;
  status: string;
  current_stage: string | null;
  page_count: number | null;
  pages_completed: number;
  pages_failed: number;
  progress_percent: string;
  error_message: string | null;
  metadata: Record<string, unknown>;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function getAccessibleDocument(user: SessionUser, id: string): Promise<DocumentRecord> {
  const access = accessFilter(user, "d", 2);
  const doc = await one<DocumentRecord>(`SELECT d.* FROM documents d WHERE d.id = $1 AND ${access.sql}`, [id, ...access.params]);
  if (!doc) throw notFound("Document");
  return doc;
}

/** Public shape: never expose storage paths or internal checkpoints. */
export function presentDocument(d: DocumentRecord) {
  const { storage_key: _s, metadata, ...rest } = d;
  const { ai_checkpoint: _a, current_run_id, ...meta } = metadata as Record<string, unknown>;
  return { ...rest, current_run_id, metadata: meta };
}
