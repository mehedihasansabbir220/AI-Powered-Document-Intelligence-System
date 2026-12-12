import { NextResponse, type NextRequest } from "next/server";
import { ZodError, type z, type ZodTypeAny } from "zod";
import { SESSION_COOKIE, userFromToken, type Role, type SessionUser } from "./auth/session";
import { env } from "./env";
import { rateLimit } from "./rateLimit";

export class HttpError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string, public readonly details?: unknown) {
    super(message);
  }
}

export const badRequest = (msg: string, details?: unknown) => new HttpError(400, "bad_request", msg, details);
export const notFound = (what = "Resource") => new HttpError(404, "not_found", `${what} not found`);
export const forbidden = () => new HttpError(403, "forbidden", "You do not have permission to perform this action");

const ROLE_RANK: Record<Role, number> = { viewer: 1, reviewer: 2, admin: 3 };

export interface HandlerContext<P> {
  user: SessionUser;
  params: P;
  requestId: string;
}

interface Options {
  role?: Role;
  rateLimitKey?: "api" | "upload";
}

type RouteCtx<P> = { params: Promise<P> };

/** Wraps a route handler with authentication, role checks, rate limiting and uniform errors. */
export function route<P = Record<string, string>>(
  opts: Options,
  handler: (req: NextRequest, ctx: HandlerContext<P>) => Promise<Response>,
) {
  return async (req: NextRequest, routeCtx: RouteCtx<P>): Promise<Response> => {
    const requestId = crypto.randomUUID();
    try {
      const user = await userFromToken(req.cookies.get(SESSION_COOKIE)?.value);
      if (!user) throw new HttpError(401, "unauthenticated", "Authentication required");
      if (opts.role && ROLE_RANK[user.role] < ROLE_RANK[opts.role]) throw forbidden();
      const kind = opts.rateLimitKey ?? "api";
      const limit = kind === "upload" ? env().UPLOAD_RATE_LIMIT_PER_MINUTE : env().API_RATE_LIMIT_PER_MINUTE;
      const rl = await rateLimit(`${kind}:${user.id}`, limit, 60);
      if (!rl.allowed) {
        return NextResponse.json(
          { error: { code: "rate_limited", message: "Too many requests. Please slow down." } },
          { status: 429, headers: { "retry-after": String(rl.resetSeconds), "x-request-id": requestId } },
        );
      }
      const res = await handler(req, { user, params: await routeCtx.params, requestId });
      res.headers.set("x-request-id", requestId);
      return res;
    } catch (err) {
      return errorResponse(err, requestId);
    }
  };
}

export function errorResponse(err: unknown, requestId: string): Response {
  if (err instanceof HttpError) {
    return NextResponse.json({ error: { code: err.code, message: err.message, details: err.details } }, { status: err.status, headers: { "x-request-id": requestId } });
  }
  if (err instanceof ZodError) {
    return NextResponse.json(
      { error: { code: "validation_error", message: "Request validation failed", details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } },
      { status: 400, headers: { "x-request-id": requestId } },
    );
  }
  console.error(`[${requestId}]`, err instanceof Error ? `${err.name}: ${err.message}` : "unknown error");
  return NextResponse.json({ error: { code: "internal_error", message: "Internal server error", request_id: requestId } }, { status: 500, headers: { "x-request-id": requestId } });
}

export async function parseJson<S extends ZodTypeAny>(req: NextRequest, schema: S): Promise<z.output<S>> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    throw badRequest("Request body must be valid JSON");
  }
  return schema.parse(body);
}

export function parseQuery<S extends ZodTypeAny>(req: NextRequest, schema: S): z.output<S> {
  return schema.parse(Object.fromEntries(req.nextUrl.searchParams.entries()));
}

export const uuidParam = (id: string) => {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) throw notFound();
  return id;
};
