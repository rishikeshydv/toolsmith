import { z } from "zod";
import { exceedsDepth } from "../../shared/depth";
import type { Db } from "../db";
import { AppError } from "../errors";
import { resolveSecret } from "../secrets-service";
import { getServer, getTool, type Caller } from "../services";
import { executeRest, type RestOptions, type RestResult } from "./rest";

const MAX_ARGUMENT_DEPTH = 500;

const inputSchema = z.object({
  arguments: z.record(z.string(), z.unknown()).default({}),
});

export type CallResult = RestResult & { tool: string; version: number };

/**
 * Runs one tool call with hand-entered arguments and returns what the
 * upstream said. This is the seed of M4's direct mode. Python tools are not
 * runnable until the sandbox exists (M4).
 */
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
  if (tool.removed) {
    throw new AppError(
      409,
      "tool_removed",
      "this tool is removed; restore it before calling it",
    );
  }
  const def = tool.definition;
  if (def.executionType !== "rest") {
    throw new AppError(
      400,
      "not_runnable_yet",
      `${def.executionType} tools run in the sandbox, which arrives in a later milestone`,
    );
  }
  const server = await getServer(db, caller, tool.serverId);
  const secret = def.authRef
    ? await resolveSecret(db, server.workspaceId, def.authRef)
    : null;
  const result = await executeRest(def, parsed.data.arguments, secret, {
    ...options,
    owner: caller.userId,
  });
  return { ...result, tool: def.name, version: tool.version };
}
