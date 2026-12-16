import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "../shared/tool-definition";
import type { Db } from "./db";
import { rejectedSuggestions, tools } from "./db/schema";
import { AppError, clip } from "./errors";
import { listUpstreamTools } from "./execution/mcp";
import type { RestOptions } from "./execution/rest";
import type { ImportReport, SkippedItem } from "./importers/report";
import { resolveSecret } from "./secrets-service";
import {
  getServer,
  importTools,
  listRemovedTools,
  listTools,
  lockServer,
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
  if (
    input.secret !== undefined &&
    input.secret !== null &&
    typeof input.secret !== "string"
  ) {
    throw new AppError(400, "invalid_input", '"secret" must be a secret name');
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
  return importTools(
    db,
    caller,
    serverId,
    { definitions: chosen, skipped, warnings },
    {},
    Object.fromEntries(chosen.map((d) => [d.name, keyOf(d.name, d)])),
  );
}

// --- Refresh ---

/** JSON with sorted keys, so two schemas that mean the same compare equal. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.entries(value as Record<string, unknown>)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/** The part of a tool an upstream controls: what a change to it would be. */
const shapeOf = (d: { description: string; inputSchema: unknown }) =>
  stable({ description: d.description, inputSchema: d.inputSchema });

const keyOf = (
  name: string,
  d: { description: string; inputSchema: unknown },
) =>
  createHash("sha256")
    .update(`${name}\0${shapeOf(d)}`)
    .digest("hex");

export interface RefreshReport {
  /** New upstream tools, now waiting as suggested tools. */
  added: string[];
  /** Stored tools the upstream changed; the change waits beside the live tool. */
  changed: string[];
  /** Stored tools the upstream no longer offers. They are kept. */
  removed: string[];
  unchanged: number;
  /** Differences found earlier that still wait for a decision. */
  waiting: number;
  skipped: SkippedItem[];
  warnings: string[];
}

/**
 * Compares an upstream's current tools with the ones stored from it. New and
 * changed tools wait for a decision (as suggested tools, and as a proposed
 * change beside the live tool); nothing else is touched. A tool the upstream
 * dropped is reported and kept.
 */
export async function refreshUpstream(
  db: Db,
  caller: Caller,
  serverId: string,
  input: { url: string; secret?: string },
  options: RestOptions = {},
): Promise<RefreshReport> {
  await getServer(db, caller, serverId);
  const url = typeof input?.url === "string" ? input.url.trim() : "";
  const stored = (
    await listTools(db, caller, serverId, { includeSuggested: true })
  ).filter(
    (t) =>
      t.definition.source?.kind === "mcp" &&
      t.definition.source.upstreamUrl === url,
  );
  if (stored.length === 0) {
    throw new AppError(
      400,
      "nothing_to_refresh",
      "this server has no tools imported from that address",
    );
  }
  // The credential the stored tools use, unless another is named.
  const authRef = stored.find((t) => t.definition.authRef)?.definition.authRef;
  const secret =
    input.secret ?? (authRef ? authRef.slice("secret:".length) : undefined);
  const { listed, definitions, invalid } = await readUpstream(
    db,
    caller,
    serverId,
    { url, ...(secret ? { secret } : {}) },
    options,
  );

  const byUpstreamName = new Map(
    stored.map((t) => [
      (t.definition.source as { upstreamTool: string }).upstreamTool,
      t,
    ]),
  );
  const rejected = new Set(
    (
      await db
        .select({ key: rejectedSuggestions.key })
        .from(rejectedSuggestions)
        .where(eq(rejectedSuggestions.serverId, serverId))
    ).map((r) => r.key),
  );
  const taken = await namesOnServer(db, serverId);
  // Tools a person took off the server stay off.
  const takenOff = new Set(
    (await listRemovedTools(db, caller, serverId))
      .filter(
        (t) =>
          t.definition.source?.kind === "mcp" &&
          t.definition.source.upstreamUrl === url,
      )
      .map(
        (t) => (t.definition.source as { upstreamTool: string }).upstreamTool,
      ),
  );

  const report: RefreshReport = {
    added: [],
    changed: [],
    removed: [],
    unchanged: 0,
    waiting: 0,
    skipped: [],
    warnings: listed.more
      ? ["the upstream lists more tools than Toolsmith reads at once"]
      : [],
  };
  const fresh: ToolDefinition[] = [];
  // No prototype, so a tool named "__proto__" is an ordinary entry.
  const marks: Record<
    string,
    { note: string | null; key: string; kind: string }
  > = Object.create(null);
  const offered = new Set(listed.tools.map((t) => t.name));

  for (const tool of listed.tools) {
    const definition = definitions.get(tool.name);
    if (!definition) {
      report.skipped.push({
        item: tool.name,
        reason: invalid.get(tool.name) ?? "the tool is not valid",
      });
      continue;
    }
    const key = keyOf(definition.name, definition);
    const existing = byUpstreamName.get(tool.name);
    if (!existing) {
      if (takenOff.has(tool.name)) continue;
      if (taken.has(definition.name)) {
        report.skipped.push({
          item: tool.name,
          reason: "a tool with this name already exists on the server",
        });
      } else if (!rejected.has(key)) {
        fresh.push(definition);
        marks[definition.name] = { note: null, key, kind: "upstream" };
      }
      continue;
    }
    if (existing.suggestion) {
      // A new tool from an earlier refresh that nobody has decided on yet.
      report.waiting += 1;
      continue;
    }
    const [row] = await db
      .select({
        pendingKey: tools.pendingKey,
        upstreamHash: tools.upstreamHash,
      })
      .from(tools)
      .where(eq(tools.id, existing.id));
    // What the upstream said last time, not what the tool says now: a person's
    // own edits are not an upstream change.
    const last = row?.upstreamHash ?? keyOf(tool.name, existing.definition);
    if (last === key) {
      if (row?.pendingKey) {
        // The upstream took its change back.
        await db.transaction(async (tx) => {
          await lockServer(tx, serverId);
          await tx
            .update(tools)
            .set({ pendingDefinition: null, pendingKey: null })
            .where(eq(tools.id, existing.id));
        });
      }
      report.unchanged += 1;
      continue;
    }
    if (row?.pendingKey === key) {
      report.waiting += 1;
    } else if (rejected.has(key)) {
      continue;
    } else {
      // The proposal keeps this tool's own name and credential.
      const proposal: ToolDefinition = {
        ...definition,
        name: existing.definition.name,
        authRef: existing.definition.authRef,
      };
      await db.transaction(async (tx) => {
        await lockServer(tx, serverId);
        await tx
          .update(tools)
          .set({ pendingDefinition: proposal, pendingKey: key })
          .where(eq(tools.id, existing.id));
      });
      report.changed.push(tool.name);
    }
  }
  for (const [name, tool] of byUpstreamName) {
    // A suggestion nobody accepted never went live, so it is not "dropped".
    if (!offered.has(name) && !tool.suggestion) report.removed.push(name);
  }

  if (fresh.length > 0) {
    const room = await serverToolRoom(db, serverId);
    const take = fresh.slice(0, room);
    for (const left of fresh.slice(room)) {
      report.skipped.push({
        item: left.name,
        reason: `a server may hold at most ${MAX_SERVER_TOOLS.toLocaleString("en-US")} tools, and this one is full`,
      });
    }
    const saved = await importTools(
      db,
      caller,
      serverId,
      { definitions: take, skipped: [], warnings: [] },
      marks,
      Object.fromEntries(take.map((d) => [d.name, keyOf(d.name, d)])),
    );
    report.added = saved.created.map((t) => t.name);
    report.skipped.push(...saved.skipped);
  }
  return report;
}
