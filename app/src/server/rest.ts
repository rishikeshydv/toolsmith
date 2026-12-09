import { callerFrom, getEnv } from "./context";
import { AppError } from "./errors";
import type { Caller } from "./services";
import type { Auth } from "./auth";
import type { Db } from "./db";

interface RestContext {
  db: Db;
  auth: Auth;
  caller: Caller;
  request: Request;
  /** Parsed JSON body, or undefined when the request has none. */
  body: unknown;
}

/**
 * Wraps a REST handler: checks the session, parses the JSON body, and turns
 * errors into `{ "error": { code, message, issues } }` with the right status.
 */
export async function handle(
  request: Request,
  run: (ctx: RestContext) => Promise<unknown>,
  successStatus = 200,
): Promise<Response> {
  try {
    const caller = await callerFrom(request.headers);
    const { db, auth } = await getEnv();
    let body: unknown;
    if (request.method === "POST" || request.method === "PUT") {
      // No body is fine (some calls need none); a body must be JSON and say so.
      const text = await readLimited(request, MAX_BODY_BYTES);
      if (text.length > 0) {
        const type = request.headers.get("content-type") ?? "";
        if (!/^application\/([\w.+-]+\+)?json(\s*;|$)/i.test(type)) {
          throw new AppError(
            415,
            "unsupported_media_type",
            "send the body as JSON with the header Content-Type: application/json",
          );
        }
        try {
          body = JSON.parse(text);
        } catch {
          throw new AppError(
            400,
            "invalid_json",
            "request body must be valid JSON",
          );
        }
      }
    }
    const result = await run({ db, auth, caller, request, body });
    return Response.json(result, { status: successStatus });
  } catch (e) {
    if (e instanceof AppError) {
      return Response.json(e.toJSON(), { status: e.status });
    }
    console.error(e);
    return Response.json(
      { error: { code: "internal", message: "internal error", issues: [] } },
      { status: 500 },
    );
  }
}

/** The largest request body any call accepts. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

/**
 * Reads the request body as text but stops as soon as it goes over `limit`
 * bytes, so a huge or endless body (even without a Content-Length header)
 * cannot fill the server's memory.
 */
async function readLimited(request: Request, limit: number): Promise<string> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  const tooLarge = () =>
    new AppError(413, "too_large", "the request body is larger than 10 MB");
  if (declared > limit) throw tooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > limit) {
      await reader.cancel();
      throw tooLarge();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
