import { NextResponse, type NextRequest } from "next/server";

/**
 * Page gate only: redirects to /login when there is no session cookie. Full session validation
 * happens server-side.
 *
 * API routes are excluded on purpose. Every API handler authenticates itself (src/server/http.ts),
 * and Next.js buffers request bodies that pass through middleware with a 10 MB cap
 * (middlewareClientMaxBodySize), which would truncate larger uploads.
 */
export function middleware(req: NextRequest) {
  if (req.nextUrl.pathname === "/login" || req.cookies.get("documind_session")) return NextResponse.next();
  const url = req.nextUrl.clone();
  url.pathname = "/login";
  url.searchParams.set("next", req.nextUrl.pathname);
  return NextResponse.redirect(url);
}

export const config = { matcher: ["/((?!api/|_next/static|_next/image|favicon.ico).*)"] };
