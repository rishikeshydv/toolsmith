import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthMiddleware } from "better-auth/api";
import { organization } from "better-auth/plugins";
import type { Db } from "./db";
import { schema } from "./db";

const MAX_NAME = 100;
/** A slug is a name plus a short random suffix (the dashboard adds 9 characters). */
const MAX_SLUG = 128;
const MAX_EMAIL = 254;

/** Paths whose body carries a name, slug or e-mail that ends up stored. */
const NAMED_PATHS = new Set([
  "/sign-up/email",
  "/update-user",
  "/organization/create",
  "/organization/update",
  "/organization/check-slug",
]);

/** True if any text anywhere in the body contains a NUL character (Postgres cannot store it). */
function hasNul(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return value.includes("\u0000");
  if (depth > 20 || value === null || typeof value !== "object") return false;
  return Object.values(value as Record<string, unknown>).some((v) =>
    hasNul(v, depth + 1),
  );
}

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
        if (hasNul(ctx.body)) {
          throw new APIError("BAD_REQUEST", {
            message: "text may not contain the NUL (zero) character",
          });
        }
        if (!NAMED_PATHS.has(ctx.path)) return;
        const body = (ctx.body ?? {}) as Record<string, unknown>;
        const data = (body["data"] ?? {}) as Record<string, unknown>;
        if ([body["slug"], data["slug"]].some((v) => tooLong(v, MAX_SLUG))) {
          throw new APIError("BAD_REQUEST", {
            message: `a slug may be at most ${MAX_SLUG} characters`,
          });
        }
        const names = [body["name"], data["name"]];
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
