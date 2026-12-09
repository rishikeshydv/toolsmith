import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  toolDefinitionSchema,
  type ToolDefinition,
} from "../shared/tool-definition";
import type { Db } from "./db";
import { schema } from "./db";
import { AppError, notFound, type Issue } from "./errors";

import type { ImportReport, ParsedImport } from "./importers/report";

const { member, serverFiles, servers, toolVersions, tools } = schema;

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

async function assertMember(db: Db, caller: Caller, workspaceId: string) {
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

async function loadTool(db: Db, caller: Caller, toolId: string) {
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
  };
}

function nameTaken(name: string) {
  return new AppError(
    409,
    "name_taken",
    `a tool named '${name}' already exists on this server`,
    [{ path: "name", message: "must be unique within a server" }],
  );
}

export async function createTool(
  db: Db,
  caller: Caller,
  serverId: string,
  input: unknown,
): Promise<ToolRecord> {
  await loadServer(db, caller, serverId);
  const definition = parseOrThrow(toolDefinitionSchema, input);

  return db.transaction(async (tx) => {
    const [clash] = await tx
      .select({ id: tools.id })
      .from(tools)
      .where(
        and(eq(tools.serverId, serverId), eq(tools.name, definition.name)),
      );
    if (clash) throw nameTaken(definition.name);

    const toolId = randomUUID();
    await tx.insert(tools).values({
      id: toolId,
      serverId,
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
      serverId,
      version: 1,
      definition,
      createdAt: row!.createdAt,
    };
  });
}

export async function updateTool(
  db: Db,
  caller: Caller,
  toolId: string,
  input: unknown,
): Promise<ToolRecord> {
  await loadTool(db, caller, toolId);
  const definition = parseOrThrow(toolDefinitionSchema, input);

  return db.transaction(async (tx) => {
    // Lock the row so two simultaneous saves get version n+1 and n+2, not two n+1s.
    const [tool] = await tx
      .select()
      .from(tools)
      .where(eq(tools.id, toolId))
      .for("update");
    if (!tool) throw notFound("tool");

    if (definition.name !== tool.name) {
      const [clash] = await tx
        .select({ id: tools.id })
        .from(tools)
        .where(
          and(
            eq(tools.serverId, tool.serverId),
            eq(tools.name, definition.name),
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
      .set({ name: definition.name, currentVersion: version })
      .where(eq(tools.id, toolId));
    return {
      id: toolId,
      serverId: tool.serverId,
      version,
      definition,
      createdAt: row!.createdAt,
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
): Promise<ToolRecord[]> {
  await loadServer(db, caller, serverId);
  const rows = await db
    .select()
    .from(tools)
    .where(eq(tools.serverId, serverId))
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
const MAX_SERVER_TOOLS = 20_000;

export async function importTools(
  db: Db,
  caller: Caller,
  serverId: string,
  parsed: ParsedImport,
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
    await tx
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for("update");
    const taken = new Set(
      (
        await tx
          .select({ name: tools.name })
          .from(tools)
          .where(eq(tools.serverId, serverId))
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
    const keptFiles = keep ? (parsed.files ?? []) : [];
    // A file already on the server with different content is refused whether
    // or not this import creates a tool, so a changed helper is never ignored
    // without a word.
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

    // A server may hold only so much in tool definitions, history included:
    // reading its tool list builds one answer from all of them.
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
      })
      .from(serverFiles)
      .where(eq(serverFiles.serverId, serverId));
    const incoming =
      creatable.reduce(
        (total, d) => total + Buffer.byteLength(JSON.stringify(d)),
        0,
      ) +
      keptFiles.reduce((total, f) => total + Buffer.byteLength(f.content), 0);
    const [rows] = await tx
      .select({ count: sql<number>`count(*)` })
      .from(tools)
      .where(eq(tools.serverId, serverId));
    if (
      Number(rows?.count ?? 0) + parsed.definitions.length >
      MAX_SERVER_TOOLS
    ) {
      throw new AppError(
        400,
        "server_too_large",
        `a server may hold at most ${MAX_SERVER_TOOLS} tools; remove tools or import fewer`,
      );
    }
    if (
      Number(held?.bytes ?? 0) + Number(heldFiles?.bytes ?? 0) + incoming >
      MAX_SERVER_BYTES
    ) {
      throw new AppError(
        400,
        "server_too_large",
        "this import would take the server over 100 MB of tool definitions and files; remove tools or import fewer",
      );
    }

    const report: ImportReport = {
      created: [],
      skipped: [...parsed.skipped],
      warnings: [...parsed.warnings],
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
      await tx.insert(tools).values({
        id: toolId,
        serverId,
        name: definition.name,
        currentVersion: 1,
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
  }));
}
