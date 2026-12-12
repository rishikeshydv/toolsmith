import type { ToolDefinition } from "../shared/tool-definition";
import { lintTool } from "../shared/tool-lint";
import { callerFrom, getEnv } from "./context";
import { mapDbError } from "./db-errors";
import { AppError } from "./errors";
import { assertSameOrigin, readLimited } from "./request-guards";

export { readLimited };
import type { Caller } from "./services";
import type { Auth } from "./auth";
import type { Db } from "./db";

/** Adds the weak-tool flags to a tool record, as the editor shows them. */
export function withWarnings<T extends { definition: ToolDefinition }>(
  record: T,
) {
  return { ...record, warnings: lintTool(record.definition) };
}

/** The biggest request body any endpoint reads. Imports allow up to 5 MB of text. */
const MAX_BODY_BYTES = 10 * 1024 * 1024;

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
    assertSameOrigin(request);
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
    if (containsNul(body)) {
      throw new AppError(
        400,
        "invalid_input",
        "text may not contain the NUL (zero) character",
      );
    }
    const result = await run({ db, auth, caller, request, body });
    return Response.json(result, { status: successStatus });
  } catch (e) {
    const known = e instanceof AppError ? e : mapDbError(e);
    if (known) {
      return Response.json(known.toJSON(), { status: known.status });
    }
    console.error(e);
    return Response.json(
      { error: { code: "internal", message: "internal error", issues: [] } },
      { status: 500 },
    );
  }
}

/** True if any text anywhere in a parsed JSON body contains a NUL character (Postgres cannot store it). */
function containsNul(value: unknown): boolean {
  const stack: unknown[] = [value];
  let seen = 0;
  while (stack.length > 0 && seen < 1_000_000) {
    const item = stack.pop();
    seen += 1;
    if (typeof item === "string") {
      if (item.includes("\u0000")) return true;
    } else if (item !== null && typeof item === "object") {
      if (Array.isArray(item)) stack.push(...item);
      else {
        for (const [k, v] of Object.entries(item)) {
          if (k.includes("\u0000")) return true;
          stack.push(v);
        }
      }
    }
  }
  return false;
}
