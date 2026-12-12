import { NextResponse } from "next/server";
import { z } from "zod";
import { badRequest, parseJson, route } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";
import { getComparison, runComparison } from "@/server/verification/service";

const schema = z.object({ left_document_id: z.string().uuid(), right_document_id: z.string().uuid() });

/** Compare two processed documents (PDF vs PDF or PDF vs spreadsheet) and store a discrepancy report. */
export const POST = route({ role: "reviewer" }, async (req, { user }) => {
  const body = await parseJson(req, schema);
  if (body.left_document_id === body.right_document_id) throw badRequest("Choose two different documents");
  const [left, right] = await Promise.all([getAccessibleDocument(user, body.left_document_id), getAccessibleDocument(user, body.right_document_id)]);
  for (const d of [left, right]) {
    if (!["completed", "needs_review"].includes(d.status)) throw badRequest(`Document "${d.original_filename}" has not finished processing (status: ${d.status})`);
  }
  const { comparisonId } = await runComparison(left.id, right.id, { triggeredBy: "manual", userId: user.id });
  return NextResponse.json({ comparison: await getComparison(comparisonId) }, { status: 201 });
});
