import type { ToolDefinition } from "../shared/tool-definition";
import { lintTool } from "../shared/tool-lint";
import { callerFrom, getEnv } from "./context";
import { AppError } from "./errors";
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

const tooLarge = () =>
  new AppError(
    413,
    "payload_too_large",
    "the request body is larger than 10 MB",
  );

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
      // Refuse an oversized body before reading it, and again after (a
      // missing or wrong Content-Length must not get around the limit).
      const declared = Number(request.headers.get("content-length") ?? 0);
      if (declared > MAX_BODY_BYTES) throw tooLarge();
      const text = await request.text();
      if (text.length > MAX_BODY_BYTES) throw tooLarge();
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
