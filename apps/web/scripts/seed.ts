import "./load-env";
import pg from "pg";
import { hashPassword } from "../src/server/auth/password";

/**
 * Creates (or updates the password of) the initial users from environment variables.
 * No default passwords are hard-coded: SEED_ADMIN_PASSWORD must be set (min 8 chars; 12+ recommended).
 */
async function main() {
  const users = [
    { email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD, name: "Administrator", role: "admin" },
    { email: process.env.SEED_REVIEWER_EMAIL, password: process.env.SEED_REVIEWER_PASSWORD, name: "Reviewer", role: "reviewer" },
    { email: process.env.SEED_VIEWER_EMAIL, password: process.env.SEED_VIEWER_PASSWORD, name: "Viewer", role: "viewer" },
  ].filter((u) => u.email && u.password);
  if (!users.length) throw new Error("Set SEED_ADMIN_EMAIL and SEED_ADMIN_PASSWORD (min 8 chars) in .env");
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    for (const u of users) {
      if (u.password!.length < 8) throw new Error(`Password for ${u.email} must be at least 8 characters`);
      if (u.password!.length < 12) console.warn(`warning: password for ${u.email} is shorter than 12 characters (fine for local dev only)`);
      await client.query(
        `INSERT INTO users (email, display_name, password_hash, role) VALUES ($1, $2, $3, $4)
         ON CONFLICT (lower(email)) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = EXCLUDED.role`,
        [u.email, u.name, await hashPassword(u.password!), u.role],
      );
      console.log(`seeded ${u.role}: ${u.email}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
