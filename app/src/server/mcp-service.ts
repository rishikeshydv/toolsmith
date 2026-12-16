import { and, eq, isNull } from "drizzle-orm";
import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "../shared/tool-definition";
import type { Db } from "./db";
import { tools } from "./db/schema";
import { AppError, clip } from "./errors";
import { listUpstreamTools } from "./execution/mcp";
import type { RestOptions } from "./execution/rest";
import type { ImportReport, SkippedItem } from "./importers/report";
import { resolveSecret } from "./secrets-service";
import {
  getServer,
  importTools,
  MAX_SERVER_TOOLS,
  serverToolRoom,
  type Caller,
} from "./services";

/** What a person gives to import from an upstream MCP server. */
export interface UpstreamInput {
  /** The server's address (Streamable HTTP). */
  url: string;
  /** The name of a vault secret to send as the credential, if the server needs one. */
  secret?: string;
  /** Only these tools (by the upstream's name). Left out: every tool. */
  tools?: string[];
}

/** One tool of the upstream as the person sees it before importing. */
export interface UpstreamToolPreview {
  name: string;
  description: string;
  /** False when Toolsmith cannot take the tool in; `reason` says why. */
  importable: boolean;
  reason?: string;
  /** A tool of this name is already on the server (it would be skipped). */
  taken: boolean;
}

/** Reads the upstream's tools and turns each into a tool definition, or a reason it cannot be. */
async function readUpstream(
  db: Db,
  caller: Caller,
  serverId: string,
  input: UpstreamInput,
  options: RestOptions,
) {
  // Membership first, so a stranger cannot make Toolsmith call anywhere.
  const server = await getServer(db, caller, serverId);
  if (typeof input?.url !== "string" || input.url.trim() === "") {
    throw new AppError(
      400,
      "invalid_input",
      'send {"url": "https://host/mcp"}',
      [{ path: "url", message: "the upstream address is required" }],
    );
  }
  if (
    input.tools !== undefined &&
    (!Array.isArray(input.tools) ||
      input.tools.some((name) => typeof name !== "string"))
  ) {
    throw new AppError(
      400,
      "invalid_input",
      '"tools" must be a list of tool names',
    );
  }
  const url = input.url.trim();
  const authRef =
    typeof input.secret === "string" && input.secret.trim() !== ""
      ? `secret:${input.secret.trim()}`
      : null;
  // The credential is read from the vault here and never leaves this call.
  const secret = authRef
    ? await resolveSecret(db, server.workspaceId, authRef)
    : null;
  const listed = await listUpstreamTools(url, secret, {
    ...options,
    owner: caller.userId,
  });
  const definitions = new Map<string, ToolDefinition>();
  const invalid = new Map<string, string>();
  for (const tool of listed.tools) {
    const parsed = toolDefinitionSchema.safeParse({
      name: tool.name,
      description: clip(tool.description.trim(), 1024) || `Calls ${tool.name}.`,
      inputSchema: tool.inputSchema,
      executionType: "mcp",
      authRef,
      source: { kind: "mcp", upstreamUrl: url, upstreamTool: tool.name },
    });
    if (parsed.success) {
      definitions.set(tool.name, parsed.data);
    } else {
      invalid.set(
        tool.name,
        parsed.error.issues[0]?.message ?? "the tool is not valid",
      );
    }
  }
  return { server, listed, definitions, invalid };
}

/** The names of the tools a server already has (those not removed). */
async function namesOnServer(db: Db, serverId: string): Promise<Set<string>> {
  const rows = await db
    .select({ name: tools.name })
    .from(tools)
    .where(and(eq(tools.serverId, serverId), isNull(tools.removedAt)));
  return new Set(rows.map((r) => r.name));
}

/**
 * Lists what an upstream offers, without saving anything, so a person can
 * choose. Each tool says whether it can be imported and whether its name is
 * already taken on the server.
 */
export async function previewUpstream(
  db: Db,
  caller: Caller,
  serverId: string,
  input: UpstreamInput,
  options: RestOptions = {},
): Promise<{ tools: UpstreamToolPreview[]; more: boolean }> {
  const { listed, definitions, invalid } = await readUpstream(
    db,
    caller,
    serverId,
    input,
    options,
  );
  const taken = await namesOnServer(db, serverId);
  return {
    more: listed.more,
    tools: listed.tools.map((tool) => ({
      name: tool.name,
      description: clip(tool.description.trim(), 300),
      importable: definitions.has(tool.name),
      ...(invalid.has(tool.name) ? { reason: invalid.get(tool.name)! } : {}),
      taken: taken.has(tool.name),
    })),
  };
}

/**
 * Imports the tools of an upstream MCP server into a server of this
 * workspace. Each becomes a tool of the `mcp` execution type that keeps the
 * upstream's name, description and input schema; calls are forwarded. All of
 * the upstream's tools come in unless `tools` names the ones to take.
 */
export async function importFromUpstream(
  db: Db,
  caller: Caller,
  serverId: string,
  input: UpstreamInput,
  options: RestOptions = {},
): Promise<ImportReport> {
  const { listed, definitions, invalid } = await readUpstream(
    db,
    caller,
    serverId,
    input,
    options,
  );
  if (input.tools) {
    const offered = new Set(listed.tools.map((t) => t.name));
    const unknown = input.tools.filter((name) => !offered.has(name));
    if (unknown.length > 0) {
      throw new AppError(
        400,
        "invalid_input",
        `the upstream does not offer: ${clip(unknown.join(", "), 300)}`,
      );
    }
  }
  const wanted = input.tools ? new Set(input.tools) : null;
  const skipped: SkippedItem[] = [];
  const chosen: ToolDefinition[] = [];
  const taken = await namesOnServer(db, serverId);
  let room = await serverToolRoom(db, serverId);
  for (const tool of listed.tools) {
    if (wanted && !wanted.has(tool.name)) continue;
    const reason = invalid.get(tool.name);
    if (reason !== undefined) {
      skipped.push({ item: tool.name, reason });
      continue;
    }
    const definition = definitions.get(tool.name)!;
    // A name that is taken is skipped by the import itself, with its reason.
    if (!taken.has(tool.name)) {
      if (room <= 0) {
        skipped.push({
          item: tool.name,
          reason: `a server may hold at most ${MAX_SERVER_TOOLS.toLocaleString("en-US")} tools, and this one is full`,
        });
        continue;
      }
      room -= 1;
    }
    chosen.push(definition);
  }
  const warnings = listed.more
    ? ["the upstream lists more tools than Toolsmith imports at once"]
    : [];
  return importTools(db, caller, serverId, {
    definitions: chosen,
    skipped,
    warnings,
  });
}
