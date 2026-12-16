import { credentialInUrl } from "../shared/tool-definition";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { and, desc, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import type { ToolDefinition } from "../shared/tool-definition";
import type { Db } from "./db";
import {
  accessKeys,
  secrets,
  serverVersions,
  servers,
  tools,
} from "./db/schema";
import { AppError } from "./errors";
import { buildDependencies, type PythonFile } from "./execution/python";
import { getServer, getServerFiles, listTools, type Caller } from "./services";

/** What one published version holds. Immutable once stored. */
export interface Bundle {
  tools: { name: string; version: number; definition: ToolDefinition }[];
  files: PythonFile[];
  /** Exact pins (`name==version`) the Python tools may import. */
  requirements: string[];
  /** The built dependency layer for `requirements`, or null when there are none. */
  depsId: string | null;
}

const MAX_REQUIREMENTS = 100;
/**
 * Published versions kept per server. Each one stores a full copy of the
 * server, so older ones are dropped when a new one is published; rollback
 * reaches the newest this many.
 */
export const KEPT_VERSIONS = 20;
const PIN =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}==[A-Za-z0-9][A-Za-z0-9.!+_-]{0,99}$/;

/** The public address of one published server's MCP endpoint. */
export function endpointFor(serverId: string): string {
  const base = (process.env.GATEWAY_PUBLIC_URL ?? "http://localhost:8080")
    .trim()
    .replace(/\/+$/, "");
  return `${base}/${serverId}/mcp`;
}

// --- Requirements ---

/** Checks a list of exact pins and returns it sorted, without repeats. */
export function parseRequirements(input: unknown): string[] {
  if (!Array.isArray(input) || input.some((r) => typeof r !== "string")) {
    throw new AppError(
      400,
      "invalid_requirements",
      'send {"requirements": ["name==1.2.3", ...]}',
    );
  }
  if (input.length > MAX_REQUIREMENTS) {
    throw new AppError(
      400,
      "invalid_requirements",
      `at most ${MAX_REQUIREMENTS} requirements are allowed`,
    );
  }
  const issues = (input as string[])
    .map((r, i) => ({ path: `requirements.${i}`, r: r.trim() }))
    .filter(({ r }) => !PIN.test(r))
    .map(({ path, r }) => ({
      path,
      message: `"${r.slice(0, 60)}" must be an exact pin like name==1.2.3 (no ranges, extras, URLs or options)`,
    }));
  if (issues.length > 0) {
    throw new AppError(
      400,
      "invalid_requirements",
      "every requirement must be an exact pin",
      issues,
    );
  }
  const unique = new Map<string, string>();
  for (const r of (input as string[]).map((x) => x.trim())) {
    const name = r
      .split("==")[0]!
      .toLowerCase()
      .replace(/[-_.]+/g, "-");
    if (unique.has(name) && unique.get(name) !== r) {
      throw new AppError(
        400,
        "invalid_requirements",
        `${name} is pinned to two different versions`,
      );
    }
    unique.set(name, r);
  }
  return [...unique.values()].sort();
}

export async function setRequirements(
  db: Db,
  caller: Caller,
  serverId: string,
  input: unknown,
): Promise<{ requirements: string[] }> {
  await getServer(db, caller, serverId);
  const body = (input ?? {}) as { requirements?: unknown };
  const requirements = parseRequirements(body.requirements ?? []);
  await db
    .update(servers)
    .set({ requirements })
    .where(eq(servers.id, serverId));
  return { requirements };
}

// --- Publish, versions, rollback ---

export interface VersionInfo {
  version: number;
  createdAt: Date;
  toolCount: number;
  live: boolean;
}

/**
 * Publishes the server's tools as a new immutable version and makes it the one
 * that answers calls. Nothing is deployed: the gateway reads the version from
 * the app on each request.
 */
export async function publishServer(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<{ version: number; endpoint: string; toolCount: number }> {
  const server = await getServer(db, caller, serverId);
  const requirements = (server.requirements as string[] | null) ?? [];
  const usesPython = (await listTools(db, caller, serverId)).some(
    (t) => t.definition.executionType === "python",
  );
  // The slow step (installing packages) happens before the lock is taken.
  const depsId =
    usesPython && requirements.length > 0
      ? await buildDependencies(requirements)
      : null;

  return db.transaction(async (tx) => {
    await tx
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for("update");
    const waiting = await tx
      .select({ id: tools.id })
      .from(tools)
      .where(
        and(
          eq(tools.serverId, serverId),
          isNull(tools.removedAt),
          or(
            isNotNull(tools.suggestionState),
            isNotNull(tools.pendingDefinition),
          ),
        ),
      );
    if (waiting.length > 0) {
      throw new AppError(
        409,
        "suggestions_pending",
        `${waiting.length} suggested tool${waiting.length === 1 ? " is" : "s are"} waiting; accept or reject ${waiting.length === 1 ? "it" : "them"} before publishing`,
      );
    }
    const records = await listTools(tx, caller, serverId);
    if (records.length === 0) {
      throw new AppError(
        400,
        "nothing_to_publish",
        "add at least one tool before publishing",
      );
    }
    for (const t of records) {
      const source = t.definition.source;
      if (
        (source?.kind === "rest" || source?.kind === "openapi") &&
        credentialInUrl(source.serverUrl, source.path) !== null
      ) {
        throw new AppError(
          400,
          "credential_in_url",
          `${t.definition.name} has a credential in its URL; put it in the vault and save the tool again`,
        );
      }
    }
    // A tool may only point at a credential that exists, or it would fail on
    // its first call.
    const refs = [
      ...new Set(
        records.flatMap((t) =>
          t.definition.authRef ? [t.definition.authRef] : [],
        ),
      ),
    ];
    if (refs.length > 0) {
      const known = new Set(
        (
          await tx
            .select({ name: secrets.name })
            .from(secrets)
            .where(eq(secrets.workspaceId, server.workspaceId))
        ).map((r) => r.name),
      );
      const missing = refs.filter((r) => !known.has(r.slice("secret:".length)));
      if (missing.length > 0) {
        throw new AppError(
          400,
          "missing_secret",
          `these credentials are not in the vault: ${missing.join(", ")}`,
        );
      }
    }
    const files = usesPython ? await getServerFiles(tx, caller, serverId) : [];
    const bundle: Bundle = {
      tools: records.map((t) => ({
        name: t.definition.name,
        version: t.version,
        definition: t.definition,
      })),
      files,
      requirements: usesPython ? requirements : [],
      depsId,
    };
    const [last] = await tx
      .select({ version: serverVersions.version })
      .from(serverVersions)
      .where(eq(serverVersions.serverId, serverId))
      .orderBy(desc(serverVersions.version))
      .limit(1);
    const version = (last?.version ?? 0) + 1;
    await tx.insert(serverVersions).values({
      id: randomUUID(),
      serverId,
      version,
      bundle,
      createdBy: caller.userId,
    });
    await tx
      .update(servers)
      .set({ liveVersion: version })
      .where(eq(servers.id, serverId));
    await tx
      .delete(serverVersions)
      .where(
        and(
          eq(serverVersions.serverId, serverId),
          lte(serverVersions.version, version - KEPT_VERSIONS),
        ),
      );
    return {
      version,
      endpoint: endpointFor(serverId),
      toolCount: bundle.tools.length,
    };
  });
}

export async function listVersions(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<{ live: number | null; endpoint: string; versions: VersionInfo[] }> {
  const server = await getServer(db, caller, serverId);
  const rows = await db
    .select({
      version: serverVersions.version,
      createdAt: serverVersions.createdAt,
      toolCount: sql<number>`jsonb_array_length(${serverVersions.bundle}->'tools')`,
    })
    .from(serverVersions)
    .where(eq(serverVersions.serverId, serverId))
    .orderBy(desc(serverVersions.version));
  return {
    live: server.liveVersion,
    endpoint: endpointFor(serverId),
    versions: rows.map((r) => ({
      version: r.version,
      createdAt: r.createdAt,
      toolCount: Number(r.toolCount),
      live: r.version === server.liveVersion,
    })),
  };
}

/** Points the endpoint at an existing version. One row changes; no call sees a gap. */
export async function rollbackServer(
  db: Db,
  caller: Caller,
  serverId: string,
  input: unknown,
): Promise<{ live: number }> {
  await getServer(db, caller, serverId);
  const version = (input as { version?: unknown } | undefined)?.version;
  if (!Number.isInteger(version) || (version as number) < 1) {
    throw new AppError(400, "invalid_input", 'send {"version": 1}', [
      { path: "version", message: "version must be a whole number" },
    ]);
  }
  // Under the server's lock, like publishing (which drops old versions), so
  // the version cannot be dropped between the check and the update.
  await db.transaction(async (tx) => {
    await tx
      .select({ id: servers.id })
      .from(servers)
      .where(eq(servers.id, serverId))
      .for("update");
    const [row] = await tx
      .select({ id: serverVersions.id })
      .from(serverVersions)
      .where(
        and(
          eq(serverVersions.serverId, serverId),
          eq(serverVersions.version, version as number),
        ),
      );
    if (!row) {
      throw new AppError(
        404,
        "not_found",
        `version ${version} not found (only the newest ${KEPT_VERSIONS} published versions are kept)`,
      );
    }
    await tx
      .update(servers)
      .set({ liveVersion: version as number })
      .where(eq(servers.id, serverId));
  });
  return { live: version as number };
}

// --- Access keys ---

const KEY_FORMAT = /^tsk_[A-Za-z0-9_-]{43}$/;

export const hashKey = (key: string) =>
  createHash("sha256").update(key).digest("hex");

/** True if `key` has the shape of a key we issue (checked before touching the database). */
export const looksLikeKey = (key: unknown): key is string =>
  typeof key === "string" && KEY_FORMAT.test(key);

export interface AccessKeyInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: Date;
  revokedAt: Date | null;
  lastUsedAt: Date | null;
}

/** Makes a key for agent clients. The key is returned once and only its hash is stored. */
export async function createAccessKey(
  db: Db,
  caller: Caller,
  serverId: string,
  input: unknown,
): Promise<AccessKeyInfo & { key: string }> {
  await getServer(db, caller, serverId);
  const name = (input as { name?: unknown } | undefined)?.name;
  if (typeof name !== "string" || name.trim().length < 1 || name.length > 80) {
    throw new AppError(400, "invalid_input", 'send {"name": "my agent"}', [
      { path: "name", message: "name must be 1 to 80 characters" },
    ]);
  }
  const key = `tsk_${randomBytes(32).toString("base64url")}`;
  const [row] = await db
    .insert(accessKeys)
    .values({
      id: randomUUID(),
      serverId,
      name: name.trim(),
      prefix: key.slice(0, 8),
      keyHash: hashKey(key),
      createdBy: caller.userId,
    })
    .returning();
  return {
    id: row!.id,
    name: row!.name,
    prefix: row!.prefix,
    createdAt: row!.createdAt,
    revokedAt: null,
    lastUsedAt: null,
    key,
  };
}

export async function listAccessKeys(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<AccessKeyInfo[]> {
  await getServer(db, caller, serverId);
  return db
    .select({
      id: accessKeys.id,
      name: accessKeys.name,
      prefix: accessKeys.prefix,
      createdAt: accessKeys.createdAt,
      revokedAt: accessKeys.revokedAt,
      lastUsedAt: accessKeys.lastUsedAt,
    })
    .from(accessKeys)
    .where(eq(accessKeys.serverId, serverId))
    .orderBy(desc(accessKeys.createdAt));
}

export async function revokeAccessKey(
  db: Db,
  caller: Caller,
  serverId: string,
  keyId: string,
): Promise<{ revoked: true }> {
  await getServer(db, caller, serverId);
  const rows = await db
    .update(accessKeys)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(accessKeys.id, keyId),
        eq(accessKeys.serverId, serverId),
        isNull(accessKeys.revokedAt),
      ),
    )
    .returning({ id: accessKeys.id });
  if (rows.length === 0) throw new AppError(404, "not_found", "key not found");
  return { revoked: true };
}
