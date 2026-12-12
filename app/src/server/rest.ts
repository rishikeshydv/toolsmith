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
  options: { importer?: boolean } = {},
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
    // The import routes carry whole files and specs in one body; their importers
    // refuse a NUL character themselves and say exactly where (the line and column
    // of a Python file, the place in a spec), which this check cannot.
    const nulAt = options.importer ? null : locateNul(body);
    if (nulAt !== null) {
      throw new AppError(
        400,
        "invalid_input",
        `${nulAt}: text may not contain the NUL (zero) character`,
        [{ path: nulAt, message: "contains a NUL (zero) character" }],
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

/**
 * Where in a parsed JSON body the first NUL character is, or null. Postgres
 * cannot store a NUL, so it is refused before anything runs, but it must say
 * where: for an uploaded file that is the file's own path, otherwise the JSON
 * path of the text (`content`, `name`, `files.3.content`).
 */
export function locateNul(value: unknown): string | null {
  const found = findNul(value);
  if (found === null) return null;
  // Only a short, printable label: a long path or one with control characters
  // is not repeated back.
  // eslint-disable-next-line no-control-regex
  const plain = found.replace(/[\u0000-\u001f\u007f]/g, "?");
  return plain.length > 80 ? `${plain.slice(0, 77)}...` : plain;
}

function findNul(value: unknown): string | null {
  const stack: { node: unknown; path: string; file: string | null }[] = [
    { node: value, path: "", file: null },
  ];
  let seen = 0;
  while (stack.length > 0 && seen < 1_000_000) {
    const { node, path, file } = stack.pop()!;
    seen += 1;
    if (typeof node === "string") {
      if (node.includes("\u0000")) return file ?? (path || "the request");
    } else if (node !== null && typeof node === "object") {
      if (Array.isArray(node)) {
        node.forEach((item, i) =>
          stack.push({
            node: item,
            path: path ? `${path}.${i}` : `${i}`,
            file,
          }),
        );
      } else {
        const record = node as Record<string, unknown>;
        // An uploaded file is named by its own path.
        const name =
          typeof record["path"] === "string" &&
          typeof record["content"] === "string"
            ? record["path"]
            : file;
        for (const [k, v] of Object.entries(record)) {
          if (k.includes("\u0000")) return name ?? (path || "the request");
          stack.push({ node: v, path: path ? `${path}.${k}` : k, file: name });
        }
      }
    }
  }
  return null;
}
