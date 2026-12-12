import { NextResponse } from "next/server";
import { route } from "@/server/http";

export const GET = route({}, async (_req, { user }) => NextResponse.json({ user }));
