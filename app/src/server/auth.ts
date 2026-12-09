import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { organization } from "better-auth/plugins";
import type { Db } from "./db";
import { schema } from "./db";

/**
 * Sign-up and sign-in with email and password. An "organization" in Better
 * Auth is a workspace in Toolsmith: one per team, with members.
 */
export function createAuth(db: Db) {
  return betterAuth({
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: { enabled: true },
    baseURL: process.env["BETTER_AUTH_URL"] ?? "http://localhost:3000",
    secret:
      process.env["BETTER_AUTH_SECRET"] ??
      "dev-only-secret-change-me-0000000000",
    plugins: [organization()],
  });
}

export type Auth = ReturnType<typeof createAuth>;
