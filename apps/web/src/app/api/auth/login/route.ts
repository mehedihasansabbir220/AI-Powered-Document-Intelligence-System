import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { audit } from "@/server/audit";
import { verifyPassword } from "@/server/auth/password";
import { createSession, SESSION_COOKIE } from "@/server/auth/session";
import { one } from "@/server/db";
import { errorResponse, HttpError, parseJson } from "@/server/http";
import { rateLimit } from "@/server/rateLimit";

const schema = z.object({ email: z.string().email().max(254), password: z.string().min(1).max(200) });

export async function POST(req: NextRequest) {
  const requestId = crypto.randomUUID();
  try {
    const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ?? "local";
    const rl = await rateLimit(`login:${ip}`, 10, 60);
    if (!rl.allowed) throw new HttpError(429, "rate_limited", "Too many login attempts. Try again in a minute.");
    const { email, password } = await parseJson(req, schema);
    const user = await one<{ id: string; password_hash: string; role: string; display_name: string }>(
      "SELECT id, password_hash, role, display_name FROM users WHERE lower(email) = lower($1) AND is_active", [email],
    );
    if (!user || !(await verifyPassword(password, user.password_hash))) {
      throw new HttpError(401, "invalid_credentials", "Invalid email or password");
    }
    const { token, expires } = await createSession(user.id);
    await audit({ actorId: user.id, eventType: "auth.login", message: "User signed in" });
    const res = NextResponse.json({ user: { id: user.id, email, role: user.role, display_name: user.display_name } });
    res.cookies.set(SESSION_COOKIE, token, { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", expires });
    return res;
  } catch (err) {
    return errorResponse(err, requestId);
  }
}
