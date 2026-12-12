import { NextResponse } from "next/server";
import { z } from "zod";
import { audit } from "@/server/audit";
import { one } from "@/server/db";
import { notFound, parseJson, route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";

const schema = z.object({ reason: z.string().trim().min(3).max(1000) });

export const POST = route<{ id: string }>({ role: "reviewer" }, async (req, { user, params }) => {
  const { reason } = await parseJson(req, schema);
  const err = await one<{ id: string; document_id: string; invoice_id: string; rule_code: string }>(
    "SELECT id, document_id, invoice_id, rule_code FROM validation_errors WHERE id = $1", [uuidParam(params.id)],
  );
  if (!err) throw notFound("Validation error");
  await getAccessibleDocument(user, err.document_id);
  await one("UPDATE validation_errors SET is_resolved = true, resolved_by = $2, resolved_at = now() WHERE id = $1 RETURNING id", [err.id, user.id]);
  await audit({ documentId: err.document_id, invoiceId: err.invoice_id, actorId: user.id, eventType: "validation.resolved", message: `Resolved ${err.rule_code}`, details: { reason } });
  return NextResponse.json({ id: err.id, is_resolved: true });
});
