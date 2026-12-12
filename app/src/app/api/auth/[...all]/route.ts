import { toNextJsHandler } from "better-auth/next-js";
import { getEnv } from "@/server/context";
import { AppError } from "@/server/errors";
import { withLimitedBody } from "@/server/request-guards";

/** Sign-up and sign-in bodies are tiny; anything bigger is not a real form. */
const MAX_BODY_BYTES = 64 * 1024;

// Sign-up and sign-in live here: POST /api/auth/sign-up/email, /api/auth/sign-in/email.
export async function GET(request: Request) {
  const { auth } = await getEnv();
  return toNextJsHandler(auth).GET(request);
}

export async function POST(incoming: Request) {
  try {
    const request = await withLimitedBody(incoming, MAX_BODY_BYTES);
    const { auth } = await getEnv();
    return toNextJsHandler(auth).POST(request);
  } catch (e) {
    if (e instanceof AppError) {
      return Response.json(e.toJSON(), { status: e.status });
    }
    throw e;
  }
}
