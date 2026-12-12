import crypto from "node:crypto";
import { cookies } from "next/headers";
import { one, query } from "../db";

export const SESSION_COOKIE = "documind_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export type Role = "admin" | "reviewer" | "viewer";
export interface SessionUser {
  id: string;
  email: string;
  display_name: string;
  role: Role;
}

const hashToken = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

export async function createSession(userId: string): Promise<{ token: string; expires: Date }> {
  const token = crypto.randomBytes(32).toString("base64url");
  const expires = new Date(Date.now() + SESSION_TTL_MS);
  await query("INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, $3)", [userId, hashToken(token), expires]);
  return { token, expires };
}

export async function destroySession(token: string): Promise<void> {
  await query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
}

export async function userFromToken(token: string | undefined): Promise<SessionUser | null> {
  if (!token) return null;
  return one<SessionUser>(
    `SELECT u.id, u.email, u.display_name, u.role
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.expires_at > now() AND u.is_active`,
    [hashToken(token)],
  );
}

/** Current user in Server Components / Route Handlers. */
export async function currentUser(): Promise<SessionUser | null> {
  const store = await cookies();
  return userFromToken(store.get(SESSION_COOKIE)?.value);
}
