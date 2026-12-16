import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "../shared/tool-definition";
import type { Db } from "./db";
import { AppError } from "./errors";
import { listUpstreamTools } from "./execution/mcp";
import type { RestOptions } from "./execution/rest";
import type { ImportReport, SkippedItem } from "./importers/report";
import { getServer, importTools, type Caller } from "./services";

/** What a person gives to import from an upstream MCP server. */
export interface UpstreamInput {
  /** The server's address (Streamable HTTP). */
  url: string;
}

/**
 * Imports the tools of an upstream MCP server into a server of this
 * workspace. Each becomes a tool of the `mcp` execution type that keeps the
 * upstream's name, description and input schema; calls are forwarded.
 */
export async function importFromUpstream(
  db: Db,
  caller: Caller,
  serverId: string,
  input: UpstreamInput,
  options: RestOptions = {},
): Promise<ImportReport> {
  // Membership first, so a stranger cannot make Toolsmith call anywhere.
  await getServer(db, caller, serverId);
  if (typeof input?.url !== "string" || input.url.trim() === "") {
    throw new AppError(
      400,
      "invalid_input",
      'send {"url": "https://host/mcp"}',
      [{ path: "url", message: "the upstream address is required" }],
    );
  }
  const url = input.url.trim();
  const listed = await listUpstreamTools(url, null, {
    ...options,
    owner: caller.userId,
  });
  const definitions: ToolDefinition[] = [];
  const skipped: SkippedItem[] = [];
  for (const tool of listed.tools) {
    const parsed = toolDefinitionSchema.safeParse({
      name: tool.name,
      description: tool.description.trim() || `Calls ${tool.name}.`,
      inputSchema: tool.inputSchema,
      executionType: "mcp",
      authRef: null,
      source: { kind: "mcp", upstreamUrl: url, upstreamTool: tool.name },
    });
    if (parsed.success) {
      definitions.push(parsed.data);
    } else {
      skipped.push({
        item: tool.name,
        reason: parsed.error.issues[0]?.message ?? "the tool is not valid",
      });
    }
  }
  const warnings = listed.more
    ? ["the upstream lists more tools than Toolsmith imports at once"]
    : [];
  return importTools(db, caller, serverId, { definitions, skipped, warnings });
}
