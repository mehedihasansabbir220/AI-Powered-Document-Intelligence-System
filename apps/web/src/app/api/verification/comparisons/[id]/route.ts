import { NextResponse } from "next/server";
import { notFound, route, uuidParam } from "@/server/http";
import { getAccessibleDocument } from "@/server/repos/documents";
import { getComparison } from "@/server/verification/service";

export const GET = route<{ id: string }>({}, async (_req, { user, params }) => {
  const cmp = await getComparison(uuidParam(params.id));
  if (!cmp) throw notFound("Comparison");
  await getAccessibleDocument(user, String(cmp.left_document_id));
  await getAccessibleDocument(user, String(cmp.right_document_id));
  return NextResponse.json({ comparison: cmp });
});
