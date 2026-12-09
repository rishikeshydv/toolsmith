import { z } from "zod";
import { exceedsDepth } from "../../shared/depth";
import type { Db } from "../db";
import { AppError } from "../errors";
import { resolveSecret } from "../secrets-service";
import {
  getServer,
  getServerFiles,
  getTool,
  type Caller,
  type ToolRecord,
} from "../services";
import { executePython } from "./python";
import { executeRest, type RestOptions } from "./rest";

const MAX_ARGUMENT_DEPTH = 500;

const inputSchema = z.object({
  arguments: z.record(z.string(), z.unknown()).default({}),
});

/** What running one tool did, for REST and Python tools alike. */
export interface CallResult {
  tool: string;
  version: number;
  kind: "rest" | "python";
  /** True if the call succeeded: an HTTP status below 400, or the function returned. */
  ok: boolean;
  durationMs: number;

  // These fields are filled for both kinds, so a single display works for either.
  /** HTTP status, or 200 / 500 for a Python function that returned / raised. */
  status: number;
  /** `GET`, `POST`, ... for REST; `PYTHON` for a Python function. */
  method: string;
  /** The URL called (credentials removed), or `file.py::function`. */
  requestUrl: string;
  headers: Record<string, string>;
  /** The upstream's body, or the function's JSON result, or the error text. */
  body: string;
  truncated: boolean;

  /** REST only: what was sent, with credentials removed. */
  request?: { headers: Record<string, string>; body: string | null };
  /** Python only: what the sandbox reported. */
  python?: {
    file: string;
    function: string;
    stdout: string;
    stderr: string;
    backend: string;
    error: { type: string; message: string; traceback: string } | null;
  };
}

/**
 * Runs a stored tool with already-parsed arguments and reports what happened.
 * Used by the playground ("Try it") and by Try Chat, so both behave the same.
 * Credentials come from the vault and never appear in the result.
 */
export async function runToolRecord(
  db: Db,
  caller: Caller,
  tool: ToolRecord,
  args: Record<string, unknown>,
  options?: RestOptions,
): Promise<CallResult> {
  if (tool.removed) {
    throw new AppError(
      409,
      "tool_removed",
      "this tool is removed; restore it before calling it",
    );
  }
  const def = tool.definition;
  const base = { tool: def.name, version: tool.version };

  if (def.executionType === "python") {
    const files = await getServerFiles(db, caller, tool.serverId);
    const run = await executePython(def, args, files);
    return {
      ...base,
      kind: "python",
      ok: run.ok,
      durationMs: run.durationMs,
      status: run.ok ? 200 : 500,
      method: "PYTHON",
      requestUrl: `${run.file}::${run.function}`,
      headers: {},
      body: run.ok
        ? JSON.stringify(run.result)
        : `${run.error?.type ?? "Error"}: ${run.error?.message ?? "the tool failed"}`,
      truncated: run.truncated,
      python: {
        file: run.file,
        function: run.function,
        stdout: run.stdout,
        stderr: run.stderr,
        backend: run.backend,
        error: run.error,
      },
    };
  }

  const server = await getServer(db, caller, tool.serverId);
  const secret = def.authRef
    ? await resolveSecret(db, server.workspaceId, def.authRef)
    : null;
  const result = await executeRest(def, args, secret, {
    ...options,
    owner: caller.userId,
  });
  return {
    ...base,
    kind: "rest",
    ok: result.status < 400,
    durationMs: result.durationMs,
    status: result.status,
    method: result.method,
    requestUrl: result.requestUrl,
    headers: result.headers,
    body: result.body,
    truncated: result.truncated,
    request: { headers: result.requestHeaders, body: result.requestBody },
  };
}

/** Runs one tool by id with hand-entered arguments (the playground's direct mode). */
export async function callTool(
  db: Db,
  caller: Caller,
  toolId: string,
  input: unknown,
  options?: RestOptions,
): Promise<CallResult> {
  const parsed = inputSchema.safeParse(input ?? {});
  if (!parsed.success) {
    throw new AppError(400, "invalid_input", 'send {"arguments": {...}}', [
      { path: "arguments", message: "arguments must be an object" },
    ]);
  }
  if (exceedsDepth(parsed.data.arguments, MAX_ARGUMENT_DEPTH)) {
    throw new AppError(
      400,
      "arguments_too_deep",
      `the arguments are nested more than ${MAX_ARGUMENT_DEPTH} levels deep`,
    );
  }
  if (JSON.stringify(parsed.data.arguments).length > 1024 * 1024) {
    throw new AppError(
      413,
      "arguments_too_large",
      "the arguments are larger than 1 MB",
    );
  }
  const tool = await getTool(db, caller, toolId);
  return runToolRecord(db, caller, tool, parsed.data.arguments, options);
}
