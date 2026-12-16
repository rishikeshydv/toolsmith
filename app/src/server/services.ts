import { referencedPythonFiles } from "../shared/python-files";
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "../shared/tool-definition";
import type { Db } from "./db";
import { schema } from "./db";
import { AppError, notFound, type Issue } from "./errors";

import type { ImportReport, ParsedImport } from "./importers/report";

const { member, secrets, serverFiles, servers, toolVersions, tools } = schema;

/** Who is calling. Every service function checks this user's workspace membership. */
export interface Caller {
  userId: string;
}

const serverNameSchema = z.object({
  name: z.string().trim().min(1, "name is required").max(100),
});

function parseOrThrow<T extends z.ZodType>(
  zodSchema: T,
  input: unknown,
): z.infer<T> {
  const result = zodSchema.safeParse(input);
  if (result.success) return result.data;
  const issues: Issue[] = result.error.issues.map((i) => ({
    path: i.path.join("."),
    message: i.message,
  }));
  const summary = issues
    .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
    .join("; ");
  throw new AppError(400, "invalid_input", summary, issues);
}

export async function assertMember(
  db: Db,
  caller: Caller,
  workspaceId: string,
) {
  const [row] = await db
    .select({ id: member.id })
    .from(member)
    .where(
      and(
        eq(member.organizationId, workspaceId),
        eq(member.userId, caller.userId),
      ),
    );
  // Same answer as "does not exist", so outsiders learn nothing.
  if (!row) throw notFound("workspace");
}

async function loadServer(db: Db, caller: Caller, serverId: string) {
  const [server] = await db
    .select()
    .from(servers)
    .where(eq(servers.id, serverId));
  if (!server) throw notFound("server");
  try {
    await assertMember(db, caller, server.workspaceId);
  } catch {
    throw notFound("server");
  }
  return server;
}

export async function loadTool(db: Db, caller: Caller, toolId: string) {
  const [tool] = await db.select().from(tools).where(eq(tools.id, toolId));
  if (!tool) throw notFound("tool");
  await loadServer(db, caller, tool.serverId).catch(() => {
    throw notFound("tool");
  });
  return tool;
}

// --- Servers ---

export async function createServer(
  db: Db,
  caller: Caller,
  workspaceId: string,
  input: unknown,
) {
  await assertMember(db, caller, workspaceId);
  const { name } = parseOrThrow(serverNameSchema, input);
  const [created] = await db
    .insert(servers)
    .values({ id: randomUUID(), workspaceId, name })
    .returning();
  return created!;
}

export async function listServers(db: Db, caller: Caller, workspaceId: string) {
  await assertMember(db, caller, workspaceId);
  return db
    .select()
    .from(servers)
    .where(eq(servers.workspaceId, workspaceId))
    .orderBy(asc(servers.createdAt));
}

export async function getServer(db: Db, caller: Caller, serverId: string) {
  return loadServer(db, caller, serverId);
}

// --- Tools ---

export interface ToolRecord {
  id: string;
  serverId: string;
  version: number;
  definition: ToolDefinition;
  createdAt: Date;
  /** True while the tool is taken off its server (it can be restored). */
  removed: boolean;
  /** Set while a model-suggested tool waits to be accepted; `note` is the risk note, if any. */
  suggestion: { note: string | null } | null;
  /** A change proposed for this live tool (a refresh from its upstream); it waits to be accepted. */
  pendingUpdate: { definition: ToolDefinition } | null;
}

async function readVersion(
  db: Db,
  tool: typeof tools.$inferSelect,
  version: number,
): Promise<ToolRecord> {
  const [row] = await db
    .select()
    .from(toolVersions)
    .where(
      and(eq(toolVersions.toolId, tool.id), eq(toolVersions.version, version)),
    );
  if (!row) throw notFound("tool version");
  return {
    id: tool.id,
    serverId: tool.serverId,
    version: row.version,
    definition: row.definition as ToolDefinition,
    createdAt: row.createdAt,
    removed: tool.removedAt !== null,
    suggestion:
      tool.suggestionState === "suggested"
        ? { note: tool.suggestionNote }
        : null,
    pendingUpdate: tool.pendingDefinition
      ? { definition: tool.pendingDefinition as ToolDefinition }
      : null,
  };
}

/**
 * A tool may only point at a vault secret that exists in its own workspace.
 * Accepts the open transaction when called inside one.
 */
async function assertAuthRefExists(
  db: Db,
  workspaceId: string,
  authRef: string | null,
) {
  if (authRef === null) return;
  const name = authRef.slice("secret:".length);
  const [row] = await db
    .select({ id: secrets.id })
    .from(secrets)
    .where(and(eq(secrets.workspaceId, workspaceId), eq(secrets.name, name)))
    // A shared lock for the rest of the transaction: a delete of this secret
    // waits until the tool that uses it is saved (and then sees it).
    .for("share");
  if (!row) {
    throw new AppError(
      400,
      "unknown_secret",
      `authRef: no secret named '${name}' exists in this workspace`,
      [
        {
          path: "authRef",
          message: `no secret named '${name}' in this workspace`,
        },
      ],
    );
  }
}

function toolIsRemoved() {
  return new AppError(
    409,
    "tool_removed",
    "this tool is removed; restore it before changing it",
  );
}

function nameTaken(name: string) {
  return new AppError(
    409,
    "name_taken",
    `a tool named '${name}' already exists on this server`,
    [{ path: "name", message: "must be unique within a server" }],
  );
}

/** Inserts a tool at version 1 inside an open transaction, after the usual checks. */
async function insertNewTool(
  tx: Db,
  caller: Caller,
  server: { id: string; workspaceId: string },
  definition: ToolDefinition,
): Promise<ToolRecord> {
  await assertAuthRefExists(tx, server.workspaceId, definition.authRef);
  const [clash] = await tx
    .select({ id: tools.id })
    .from(tools)
    .where(
      and(
        eq(tools.serverId, server.id),
        eq(tools.name, definition.name),
        isNull(tools.removedAt),
      ),
    );
  if (clash) throw nameTaken(definition.name);

  const toolId = randomUUID();
  await tx.insert(tools).values({
    id: toolId,
    serverId: server.id,
    name: definition.name,
    currentVersion: 1,
  });
  const [row] = await tx
    .insert(toolVersions)
    .values({
      id: randomUUID(),
      toolId,
      version: 1,
      definition,
      createdBy: caller.userId,
    })
    .returning();
  return {
    id: toolId,
    serverId: server.id,
    version: 1,
    definition,
    createdAt: row!.createdAt,
    removed: false,
    suggestion: null,
    pendingUpdate: null,
  };
}

export async function createTool(
  db: Db,
  caller: Caller,
  serverId: string,
  input: unknown,
): Promise<ToolRecord> {
  const server = await loadServer(db, caller, serverId);
  const definition = parseOrThrow(toolDefinitionSchema, input);

  return db.transaction(async (tx) => {
    await lockServer(tx, serverId);
    const created = await insertNewTool(tx, caller, server, definition);
    await assertServerWithinLimits(tx, serverId, {
      incomingBytes: 0,
      incomingTools: 0,
    });
    return created;
  });
}

export async function updateTool(
  db: Db,
  caller: Caller,
  toolId: string,
  input: unknown,
  options: { clearPending?: boolean } = {},
): Promise<ToolRecord> {
  const existing = await loadTool(db, caller, toolId);
  const server = await loadServer(db, caller, existing.serverId);
  const proposed = parseOrThrow(toolDefinitionSchema, input);

  return db.transaction(async (tx) => {
    await lockServer(tx, existing.serverId);
    // Lock the row so two simultaneous saves get version n+1 and n+2, not two n+1s.
    const [tool] = await tx
      .select()
      .from(tools)
      .where(eq(tools.id, toolId))
      .for("update");
    if (!tool) throw notFound("tool");
    if (tool.removedAt) throw toolIsRemoved();
    if (options.clearPending && !tool.pendingDefinition) {
      throw new AppError(
        409,
        "not_suggested",
        "this tool has no proposed change waiting to be accepted",
      );
    }

    // A proposed change brings the new description, inputs and source; the name
    // and credential stay as the tool has them now, whatever they were when
    // the change was proposed.
    const live = options.clearPending
      ? (await readVersion(tx, tool, tool.currentVersion)).definition
      : null;
    const definition = live
      ? { ...proposed, name: live.name, authRef: live.authRef }
      : proposed;

    await assertAuthRefExists(tx, server.workspaceId, definition.authRef);
    if (definition.name !== tool.name) {
      const [clash] = await tx
        .select({ id: tools.id })
        .from(tools)
        .where(
          and(
            eq(tools.serverId, tool.serverId),
            eq(tools.name, definition.name),
            isNull(tools.removedAt),
          ),
        );
      if (clash) throw nameTaken(definition.name);
    }

    const version = tool.currentVersion + 1;
    const [row] = await tx
      .insert(toolVersions)
      .values({
        id: randomUUID(),
        toolId,
        version,
        definition,
        createdBy: caller.userId,
      })
      .returning();
    await tx
      .update(tools)
      .set({
        name: definition.name,
        currentVersion: version,
        ...(options.clearPending
          ? {
              pendingDefinition: null,
              pendingKey: null,
              // The shape the upstream gave is now the one in use.
              upstreamHash: tool.pendingKey,
            }
          : {}),
      })
      .where(eq(tools.id, toolId));
    // History counts toward the server's size, so a new version can go over.
    await assertServerWithinLimits(tx, tool.serverId, {
      incomingBytes: 0,
      incomingTools: 0,
    });
    return {
      id: toolId,
      serverId: tool.serverId,
      version,
      definition,
      createdAt: row!.createdAt,
      removed: false,
      suggestion:
        tool.suggestionState === "suggested"
          ? { note: tool.suggestionNote }
          : null,
      pendingUpdate:
        tool.pendingDefinition && !options.clearPending
          ? { definition: tool.pendingDefinition as ToolDefinition }
          : null,
    };
  });
}

export async function getTool(
  db: Db,
  caller: Caller,
  toolId: string,
  version?: number,
): Promise<ToolRecord> {
  const tool = await loadTool(db, caller, toolId);
  return readVersion(db, tool, version ?? tool.currentVersion);
}

export async function listTools(
  db: Db,
  caller: Caller,
  serverId: string,
  options: { includeSuggested?: boolean } = {},
): Promise<ToolRecord[]> {
  await loadServer(db, caller, serverId);
  // A suggested tool is not a tool of the server until it is accepted, so
  // publishing, exporting, scoring and chatting never see it.
  const rows = await db
    .select()
    .from(tools)
    .where(
      and(
        eq(tools.serverId, serverId),
        isNull(tools.removedAt),
        options.includeSuggested ? undefined : isNull(tools.suggestionState),
      ),
    )
    .orderBy(asc(tools.createdAt));
  return Promise.all(rows.map((t) => readVersion(db, t, t.currentVersion)));
}

/** The source files stored with a server (uploaded Python), for running its tools. */
export async function getServerFiles(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<{ path: string; content: string }[]> {
  await loadServer(db, caller, serverId);
  const rows = await db
    .select({ path: serverFiles.path, content: serverFiles.content })
    .from(serverFiles)
    .where(eq(serverFiles.serverId, serverId))
    .orderBy(asc(serverFiles.path));
  return rows;
}

/** Tools taken off this server that can still be restored. */
export async function listRemovedTools(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<ToolRecord[]> {
  await loadServer(db, caller, serverId);
  const rows = await db
    .select()
    .from(tools)
    .where(and(eq(tools.serverId, serverId), isNotNull(tools.removedAt)))
    .orderBy(asc(tools.createdAt));
  return Promise.all(rows.map((t) => readVersion(db, t, t.currentVersion)));
}

/**
 * Saves a parsed import. Everything goes in one transaction: if anything
 * fails, nothing is kept. A tool whose name already exists on the server is
 * skipped and reported, never overwritten; a file whose path already exists
 * must be byte-for-byte identical, otherwise the whole import is refused
 * (changing code underneath existing tools would be a silent edit).
 */
/** The most tool definitions (all versions) one server may hold. */
const MAX_SERVER_BYTES = 100 * 1024 * 1024;
const MAX_TOOLS_PER_IMPORT = 5000;
export const MAX_SERVER_TOOLS = 20_000;

/** How many more tools a server may take before it holds the most it may. */
export async function serverToolRoom(
  db: Db,
  serverId: string,
): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)` })
    .from(tools)
    .where(eq(tools.serverId, serverId));
  return Math.max(0, MAX_SERVER_TOOLS - Number(row?.count ?? 0));
}
/**
 * Python files one server may hold. Every size limit counts bytes; without a
 * count, a server of a few hundred thousand tiny files fits in 100 MB and makes
 * every pass over a server's files (scoring, export, replacing a file) slow
 * and memory-hungry for everyone on the same app instance.
 */
export const MAX_SERVER_FILES = 5_000;

/**
 * Bytes of tool definitions (all versions) one server may hold. The gateway
 * reads a published server's tools in one answer of at most 16 MB, so the
 * limit stays well below that; files have their own, larger share of the
 * 100 MB.
 */
export const MAX_DEFINITION_BYTES = 12 * 1024 * 1024;

/**
 * Bytes of Python files one server may hold. Every Python call sends the
 * server's files to the sandbox, which refuses more than 10 MB in one call
 * (`MAX_TOTAL_BYTES` in the sandbox API), so a server may not hold more.
 */
export const MAX_FILE_BYTES_TOTAL = 10 * 1024 * 1024;

/** Changes to one server take turns: the checks of the next one see this one. */
export async function lockServer(tx: Db, serverId: string): Promise<void> {
  await tx
    .select({ id: servers.id })
    .from(servers)
    .where(eq(servers.id, serverId))
    .for("update");
}

/**
 * The size limits of one server: files, tools, and bytes of definitions plus
 * files. Every way of adding files or tools to a server calls this inside the
 * transaction that adds them, after taking the server's row lock, so the
 * checks see the result of the previous change.
 */
async function assertServerWithinLimits(
  tx: Db,
  serverId: string,
  incoming: { incomingBytes: number; incomingTools: number },
): Promise<void> {
  // Reading a server's tool list builds one answer from all its definitions,
  // history included, so they count too.
  const [held] = await tx
    .select({
      bytes: sql<number>`coalesce(sum(octet_length(${toolVersions.definition}::text)), 0)`,
    })
    .from(toolVersions)
    .innerJoin(tools, eq(tools.id, toolVersions.toolId))
    .where(eq(tools.serverId, serverId));
  const [heldFiles] = await tx
    .select({
      bytes: sql<number>`coalesce(sum(octet_length(${serverFiles.content})), 0)`,
      count: sql<number>`count(*)`,
    })
    .from(serverFiles)
    .where(eq(serverFiles.serverId, serverId));
  if (Number(heldFiles?.count ?? 0) > MAX_SERVER_FILES) {
    throw new AppError(
      400,
      "server_too_large",
      `a server may hold at most ${MAX_SERVER_FILES} Python files; this change would take it over that. Import a smaller folder, or only the files your tools need`,
    );
  }
  const [rows] = await tx
    .select({ count: sql<number>`count(*)` })
    .from(tools)
    .where(eq(tools.serverId, serverId));
  if (Number(rows?.count ?? 0) + incoming.incomingTools > MAX_SERVER_TOOLS) {
    throw new AppError(
      400,
      "server_too_large",
      `a server may hold at most ${MAX_SERVER_TOOLS} tools; remove tools or import fewer`,
    );
  }
  if (Number(heldFiles?.bytes ?? 0) > MAX_FILE_BYTES_TOTAL) {
    throw new AppError(
      400,
      "server_too_large",
      "a server may hold at most 10 MB of Python files (the sandbox runs them in one piece); import only the files your tools need",
    );
  }
  if (
    Number(held?.bytes ?? 0) + incoming.incomingBytes >
    MAX_DEFINITION_BYTES
  ) {
    throw new AppError(
      400,
      "server_too_large",
      "this change would take the server over 12 MB of tool definitions (all versions count); remove tools or import fewer",
    );
  }
  if (
    Number(held?.bytes ?? 0) +
      Number(heldFiles?.bytes ?? 0) +
      incoming.incomingBytes >
    MAX_SERVER_BYTES
  ) {
    throw new AppError(
      400,
      "server_too_large",
      "this change would take the server over 100 MB of tool definitions and files; remove tools or import fewer",
    );
  }
}

/** What `importTools` records for tools that are suggestions, by tool name. */
export type SuggestionMarks = Record<
  string,
  { note: string | null; key: string; kind: string }
>;

export async function importTools(
  db: Db,
  caller: Caller,
  serverId: string,
  parsed: ParsedImport,
  suggestions: SuggestionMarks = {},
  upstreamHashes: Record<string, string> = {},
): Promise<ImportReport> {
  await loadServer(db, caller, serverId);

  if (parsed.definitions.length > MAX_TOOLS_PER_IMPORT) {
    throw new AppError(
      400,
      "too_many_tools",
      `an import may create at most ${MAX_TOOLS_PER_IMPORT} tools; import it in parts`,
    );
  }

  return db.transaction(async (tx) => {
    // Imports into one server take turns, so the size and count checks below
    // always see the result of the previous import.
    await lockServer(tx, serverId);
    const taken = new Set(
      (
        await tx
          .select({ name: tools.name })
          .from(tools)
          .where(and(eq(tools.serverId, serverId), isNull(tools.removedAt)))
      ).map((t) => t.name),
    );
    // Tools that will really be created (a name already on the server, or
    // repeated in this import, is skipped). Files are kept only when at least
    // one tool is created, and then all of them: a tool may import a helper
    // module or a package that has no tool of its own. An import that creates
    // nothing stores nothing.
    const seenNames = new Set<string>();
    const creatable = parsed.definitions.filter((d) => {
      if (taken.has(d.name) || seenNames.has(d.name)) return false;
      seenNames.add(d.name);
      return true;
    });
    const keep = creatable.length > 0;
    // A file already on the server with different content is refused whether
    // or not this import creates a tool, so a changed helper is never ignored
    // without a word.
    const isUnused = unusedFileCheck(tx, caller, serverId);
    for (const file of parsed.files ?? []) {
      const [existing] = await tx
        .select()
        .from(serverFiles)
        .where(
          and(
            eq(serverFiles.serverId, serverId),
            eq(serverFiles.path, file.path),
          ),
        );
      if (existing && existing.content !== file.content) {
        // A file that no active tool uses (it is left over from a removed
        // tool) can be replaced: nothing depends on its old content.
        if (await isUnused(file.path)) {
          await tx
            .update(serverFiles)
            .set({ content: file.content })
            .where(eq(serverFiles.id, existing.id));
          continue;
        }
        throw new AppError(
          409,
          "file_changed",
          `${file.path} already exists on this server with different content; nothing was imported`,
          [
            {
              path: file.path,
              message: "already exists with different content",
            },
          ],
        );
      }
      if (!existing && keep) {
        await tx.insert(serverFiles).values({
          id: randomUUID(),
          serverId,
          path: file.path,
          content: file.content,
        });
      }
    }

    // The new files are already stored in this transaction; only the new
    // definitions are still to add.
    const incoming = creatable.reduce(
      (total, d) => total + Buffer.byteLength(JSON.stringify(d)),
      0,
    );
    await assertServerWithinLimits(tx, serverId, {
      incomingBytes: incoming,
      incomingTools: parsed.definitions.length,
    });

    const report: ImportReport = {
      created: [],
      skipped: [...parsed.skipped],
      warnings: [...parsed.warnings],
      ...(parsed.runtimeBound?.length
        ? { runtimeBound: parsed.runtimeBound }
        : {}),
    };

    for (const definition of parsed.definitions) {
      if (taken.has(definition.name)) {
        report.skipped.push({
          item: definition.name,
          reason:
            "a tool with this name already exists on the server; it was not overwritten",
        });
        continue;
      }
      taken.add(definition.name);
      const toolId = randomUUID();
      // Own properties only: a tool may be named "constructor" or "toString".
      const mark = Object.hasOwn(suggestions, definition.name)
        ? suggestions[definition.name]
        : undefined;
      const upstreamHash = Object.hasOwn(upstreamHashes, definition.name)
        ? upstreamHashes[definition.name]
        : undefined;
      await tx.insert(tools).values({
        id: toolId,
        serverId,
        name: definition.name,
        currentVersion: 1,
        ...(upstreamHash ? { upstreamHash } : {}),
        ...(mark
          ? {
              suggestionState: "suggested",
              suggestionNote: mark.note,
              suggestionKey: mark.key,
              suggestionKind: mark.kind,
            }
          : {}),
      });
      await tx.insert(toolVersions).values({
        id: randomUUID(),
        toolId,
        version: 1,
        definition,
        createdBy: caller.userId,
      });
      report.created.push({ name: definition.name, toolId });
    }
    return report;
  });
}

/**
 * Sets a tool back to how an earlier version looked. History is never
 * rewritten: this adds a new version whose content equals the chosen one.
 */
export async function revertTool(
  db: Db,
  caller: Caller,
  toolId: string,
  version: number,
): Promise<ToolRecord> {
  const target = await getTool(db, caller, toolId, version);
  return updateTool(db, caller, toolId, target.definition);
}

/** Takes a tool off its server. It keeps its history and can be restored. */
export async function removeTool(db: Db, caller: Caller, toolId: string) {
  const tool = await loadTool(db, caller, toolId);
  const removedAt = tool.removedAt ?? new Date();
  await db.update(tools).set({ removedAt }).where(eq(tools.id, toolId));
  return { id: toolId, removedAt };
}

/** Puts a removed tool back, unless its name or secret is no longer available. */
export async function restoreTool(
  db: Db,
  caller: Caller,
  toolId: string,
): Promise<ToolRecord> {
  const loaded = await loadTool(db, caller, toolId);
  const server = await loadServer(db, caller, loaded.serverId);
  return db.transaction(async (tx) => {
    const [tool] = await tx
      .select()
      .from(tools)
      .where(eq(tools.id, toolId))
      .for("update");
    if (!tool) throw notFound("tool");
    const current = await readVersion(tx, tool, tool.currentVersion);
    if (tool.removedAt) {
      const [clash] = await tx
        .select({ id: tools.id })
        .from(tools)
        .where(
          and(
            eq(tools.serverId, tool.serverId),
            eq(tools.name, tool.name),
            isNull(tools.removedAt),
          ),
        );
      if (clash) throw nameTaken(tool.name);
      await assertAuthRefExists(
        tx,
        server.workspaceId,
        current.definition.authRef,
      );
      await tx
        .update(tools)
        .set({ removedAt: null })
        .where(eq(tools.id, toolId));
    }
    // `current` was read before the flag was cleared, so report the new state.
    return { ...current, removed: false };
  });
}

const MAX_LIBRARY_TOOLS = 2_000;
const MAX_LIBRARY_BYTES = 16 * 1024 * 1024;

/** Every active tool in a workspace, with the server it lives on. */
export async function listWorkspaceTools(
  db: Db,
  caller: Caller,
  workspaceId: string,
) {
  await assertMember(db, caller, workspaceId);
  const rows = await db
    .select({ tool: tools, server: servers })
    .from(tools)
    .innerJoin(servers, eq(tools.serverId, servers.id))
    .where(
      and(
        eq(servers.workspaceId, workspaceId),
        isNull(tools.removedAt),
        isNull(tools.suggestionState),
      ),
    )
    .orderBy(asc(servers.name), asc(tools.name))
    // A workspace may hold any number of servers; the library shows the first
    // MAX_LIBRARY_TOOLS (by server and tool name) so one answer stays small.
    .limit(MAX_LIBRARY_TOOLS);
  // Tools are read one by one until their definitions add up to the size
  // budget, so the answer stays small whatever the servers hold.
  const library: {
    server: { id: string; name: string };
    tool: ToolRecord;
  }[] = [];
  let bytes = 0;
  for (const { tool, server } of rows) {
    const record = await readVersion(db, tool, tool.currentVersion);
    bytes += Buffer.byteLength(JSON.stringify(record.definition));
    if (bytes > MAX_LIBRARY_BYTES) break;
    library.push({
      server: { id: server.id, name: server.name },
      tool: record,
    });
  }
  return library;
}

/**
 * Copies a tool from another server in the same workspace (the library) onto
 * this one. A Python tool brings its source file along. The copy starts at
 * version 1 with its own history.
 */
export async function copyTool(
  db: Db,
  caller: Caller,
  serverId: string,
  input: unknown,
): Promise<ToolRecord> {
  const { fromToolId, name } = parseOrThrow(
    z.object({
      fromToolId: z.string().min(1),
      name: z.string().optional(),
    }),
    input,
  );
  const target = await loadServer(db, caller, serverId);
  const sourceTool = await loadTool(db, caller, fromToolId);
  if (sourceTool.suggestionState) {
    throw new AppError(
      409,
      "suggested_tool",
      "this tool is a suggestion waiting to be accepted; accept it before copying it",
    );
  }
  const sourceServer = await loadServer(db, caller, sourceTool.serverId);
  if (sourceServer.workspaceId !== target.workspaceId) {
    throw new AppError(
      400,
      "different_workspace",
      "tools can only be copied between servers in the same workspace",
    );
  }
  const original = await readVersion(db, sourceTool, sourceTool.currentVersion);
  const definition = parseOrThrow(toolDefinitionSchema, {
    ...original.definition,
    ...(name ? { name } : {}),
  });

  return db.transaction(async (tx) => {
    await lockServer(tx, serverId);
    if (definition.source?.kind === "python") {
      const file = definition.source.file;
      const [from] = await tx
        .select()
        .from(serverFiles)
        .where(
          and(
            eq(serverFiles.serverId, sourceServer.id),
            eq(serverFiles.path, file),
          ),
        );
      if (from) {
        const [there] = await tx
          .select()
          .from(serverFiles)
          .where(
            and(eq(serverFiles.serverId, serverId), eq(serverFiles.path, file)),
          );
        if (there && there.content !== from.content) {
          throw new AppError(
            409,
            "file_changed",
            `${file} already exists on this server with different content`,
          );
        }
        if (!there) {
          await tx.insert(serverFiles).values({
            id: randomUUID(),
            serverId,
            path: file,
            content: from.content,
          });
        }
      }
    }
    const copied = await insertNewTool(tx, caller, target, definition);
    // The copy and its file are already stored in this transaction.
    await assertServerWithinLimits(tx, serverId, {
      incomingBytes: 0,
      incomingTools: 0,
    });
    return copied;
  });
}

/**
 * Answers "does no active tool of the server use this file?" (directly or
 * through what it loads). The set of used files is worked out once, the first
 * time it is asked, however many files an import changes.
 */
function unusedFileCheck(tx: Db, caller: Caller, serverId: string) {
  let used: Promise<Set<string>> | null = null;
  return async (path: string): Promise<boolean> => {
    used ??= (async () => {
      const defs = (
        await listTools(tx, caller, serverId, { includeSuggested: true })
      ).map((t) => t.definition);
      const files = await tx
        .select({ path: serverFiles.path, content: serverFiles.content })
        .from(serverFiles)
        .where(eq(serverFiles.serverId, serverId));
      return referencedPythonFiles(defs, files);
    })();
    return !(await used).has(path);
  };
}

export async function listToolVersions(
  db: Db,
  caller: Caller,
  toolId: string,
): Promise<ToolRecord[]> {
  const tool = await loadTool(db, caller, toolId);
  const rows = await db
    .select()
    .from(toolVersions)
    .where(eq(toolVersions.toolId, tool.id))
    .orderBy(desc(toolVersions.version));
  return rows.map((r) => ({
    id: tool.id,
    serverId: tool.serverId,
    version: r.version,
    definition: r.definition as ToolDefinition,
    createdAt: r.createdAt,
    removed: tool.removedAt !== null,
    suggestion:
      tool.suggestionState === "suggested"
        ? { note: tool.suggestionNote }
        : null,
    pendingUpdate: null,
  }));
}
