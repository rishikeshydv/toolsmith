import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { organization } from "better-auth/plugins";
import type { Db } from "./db";
import { schema } from "./db";

const MAX_NAME = 100;
const MAX_EMAIL = 254;

/** Paths whose body carries a name, slug or e-mail that ends up stored. */
const NAMED_PATHS = new Set([
  "/sign-up/email",
  "/update-user",
  "/organization/create",
  "/organization/update",
  "/organization/check-slug",
]);

function tooLong(value: unknown, max: number): boolean {
  return typeof value === "string" && value.length > max;
}

/**
 * The signing secret. With data kept on disk or in Postgres it must be set:
 * a built-in fallback is public (it is in the source), and anyone who knows
 * it can forge a session cookie's signature. Only a throwaway in-memory
 * instance (development, tests) may use the fallback.
 */
function authSecret(): string {
  const secret = process.env["BETTER_AUTH_SECRET"];
  if (secret) return secret;
  if (process.env["DATABASE_URL"] || process.env["PGLITE_DIR"]) {
    throw new Error(
      "BETTER_AUTH_SECRET is required when data is kept on disk or in Postgres (openssl rand -base64 32)",
    );
  }
  return "dev-only-secret-change-me-0000000000";
}

/**
 * Sign-up and sign-in with email and password. An "organization" in Better
 * Auth is a workspace in Toolsmith: one per team, with members.
 */
export function createAuth(db: Db) {
  return betterAuth({
    database: drizzleAdapter(db, { provider: "pg", schema }),
    emailAndPassword: { enabled: true },
    baseURL: process.env["BETTER_AUTH_URL"] ?? "http://localhost:3000",
    secret: authSecret(),
    plugins: [organization()],
    hooks: {
      // Names and e-mail addresses have a size limit, so one account cannot
      // fill the server's memory or slow every later request with a huge name.
      before: createAuthMiddleware(async (ctx) => {
        if (!NAMED_PATHS.has(ctx.path)) return;
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const data = (body["data"] ?? {}) as Record<string, unknown>;
        const names = [body["name"], body["slug"], data["name"], data["slug"]];
        if (names.some((v) => tooLong(v, MAX_NAME))) {
          throw new APIError("BAD_REQUEST", {
            message: `names may be at most ${MAX_NAME} characters`,
          });
        }
        if (tooLong(body["email"], MAX_EMAIL)) {
          throw new APIError("BAD_REQUEST", {
            message: `an e-mail address may be at most ${MAX_EMAIL} characters`,
          });
        }
      }),
    },
  });
}

export type Auth = ReturnType<typeof createAuth>;
