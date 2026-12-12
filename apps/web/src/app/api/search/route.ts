import { NextResponse } from "next/server";
import { z } from "zod";
import { parseQuery, route } from "@/server/http";
import { search } from "@/server/search/service";

const schema = z.object({
  q: z.string().max(500).optional(),
  mode: z.enum(["keyword", "semantic", "hybrid"]).default("hybrid"),
  supplier: z.string().max(200).optional(),
  customer: z.string().max(200).optional(),
  invoice_number: z.string().max(100).optional(),
  date_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  date_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  min_total: z.coerce.number().optional(),
  max_total: z.coerce.number().optional(),
  currency: z.string().regex(/^[A-Za-z]{3}$/).transform((s) => s.toUpperCase()).optional(),
  status: z.string().max(30).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});

export const GET = route({}, async (req, { user }) => NextResponse.json(await search(user, parseQuery(req, schema))));
