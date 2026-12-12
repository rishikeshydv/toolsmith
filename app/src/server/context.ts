import { createAuth, type Auth } from "./auth";
import { createDb, type Db } from "./db";
import { AppError } from "./errors";
import { assertVaultKey } from "./secrets-service";
import type { Caller } from "./services";

interface Env {
  db: Db;
  auth: Auth;
}

// Cached on globalThis so Next's dev reloads reuse one database connection.
const globalForEnv = globalThis as unknown as { __toolsmithEnv?: Promise<Env> };

/** The app's database and auth, created once per process. */
export function getEnv(): Promise<Env> {
  globalForEnv.__toolsmithEnv ??= (async () => {
    const db = await createDb();
    // Fail now, with a clear message, rather than on someone's first credential.
    await assertVaultKey(db);
    return { db, auth: createAuth(db) };
  })();
  return globalForEnv.__toolsmithEnv;
}

/** Reads the signed-in user from the request's session cookie. */
export async function callerFrom(headers: Headers): Promise<Caller> {
  const { auth } = await getEnv();
  const session = await auth.api.getSession({ headers });
  if (!session) {
    throw new AppError(401, "unauthenticated", "sign in to use this API");
  }
  return { userId: session.user.id };
}
