import { query, type Queryable } from "./db";

export interface AuditEvent {
  documentId?: string | null;
  invoiceId?: string | null;
  actorId?: string | null;
  eventType: string;
  stage?: string | null;
  message: string;
  details?: Record<string, unknown>;
}

/** Append-only audit trail. Never include document text, API keys or raw model output in details. */
export async function audit(e: AuditEvent, client?: Queryable): Promise<void> {
  await query(
    `INSERT INTO processing_history (document_id, invoice_id, actor_id, actor_type, event_type, stage, message, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [e.documentId ?? null, e.invoiceId ?? null, e.actorId ?? null, e.actorId ? "user" : "system", e.eventType, e.stage ?? null, e.message, JSON.stringify(e.details ?? {})],
    client,
  );
}
