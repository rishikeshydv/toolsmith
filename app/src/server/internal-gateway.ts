import { createHash, timingSafeEqual } from "node:crypto";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { exceedsDepth } from "../shared/depth";
import { getEnv } from "./context";
import type { Db } from "./db";
import { accessKeys, serverVersions, servers } from "./db/schema";
import { AppError } from "./errors";
import { runDefinition, type CallResult } from "./execution/call";
import { hashKey, looksLikeKey, type Bundle } from "./publish-service";
import { readLimited } from "./rest";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const MAX_ARGUMENT_DEPTH = 500;
const MAX_ARGUMENT_BYTES = 1024 * 1024;
/** Bundles with more than this many bytes of files are not kept in memory. */
const CACHEABLE_BYTES = 2 * 1024 * 1024;
const MAX_CACHED = 16;

/** The one answer for every key problem, so a caller learns nothing about why. */
const invalidKey = () =>
  new AppError(401, "invalid_access_key", "the access key is not valid");

const digest = (value: string) => createHash("sha256").update(value).digest();

/**
 * Only the gateway may use these routes: it presents `GATEWAY_TOKEN`. With no
 * token configured the routes do not exist.
 */
function assertGateway(request: Request) {
  const expected = process.env["GATEWAY_TOKEN"];
  if (!expected) throw new AppError(404, "not_found", "not found");
  const header = request.headers.get("authorization") ?? "";
  const presented = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!timingSafeEqual(digest(presented), digest(expected))) {
    throw new AppError(401, "unauthenticated", "not the gateway");
  }
}

/** Runs an internal handler: gateway token, JSON body, errors as clean responses. */
export async function handleInternal(
  request: Request,
  run: (db: Db, body: Record<string, unknown>) => Promise<unknown>,
): Promise<Response> {
  try {
    assertGateway(request);
    const text = await readLimited(request, MAX_BODY_BYTES);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new AppError(400, "invalid_json", "request body must be JSON");
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      throw new AppError(400, "invalid_json", "send a JSON object");
    }
    const { db } = await getEnv();
    return Response.json(await run(db, body as Record<string, unknown>));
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

/**
 * Checks an access key for one server. Any problem (not a key, unknown,
 * revoked, belongs to another server, server not published) is the same 401.
 */
async function verifyAccessKey(db: Db, serverId: unknown, key: unknown) {
  if (typeof serverId !== "string" || !looksLikeKey(key)) throw invalidKey();
  const [row] = await db
    .select({
      keyId: accessKeys.id,
      workspaceId: servers.workspaceId,
      liveVersion: servers.liveVersion,
    })
    .from(accessKeys)
    .innerJoin(servers, eq(servers.id, accessKeys.serverId))
    .where(
      and(
        eq(accessKeys.keyHash, hashKey(key)),
        eq(accessKeys.serverId, serverId),
        isNull(accessKeys.revokedAt),
      ),
    );
  if (!row || row.liveVersion === null) throw invalidKey();
  // Recorded at most once a minute, so a busy key does not write on every call.
  await db
    .update(accessKeys)
    .set({ lastUsedAt: new Date() })
    .where(
      and(
        eq(accessKeys.id, row.keyId),
        or(
          isNull(accessKeys.lastUsedAt),
          lt(accessKeys.lastUsedAt, sql`now() - interval '1 minute'`),
        ),
      ),
    )
    .catch(() => undefined);
  return { ...row, liveVersion: row.liveVersion };
}

// A published version never changes, so it can be kept without checking.
const bundles = new Map<string, Bundle>();

async function loadBundle(
  db: Db,
  serverId: string,
  version: number,
): Promise<Bundle | null> {
  const cacheKey = `${serverId}:${version}`;
  const cached = bundles.get(cacheKey);
  if (cached) return cached;
  const [row] = await db
    .select({ bundle: serverVersions.bundle })
    .from(serverVersions)
    .where(
      and(
        eq(serverVersions.serverId, serverId),
        eq(serverVersions.version, version),
      ),
    );
  if (!row) return null;
  const bundle = row.bundle as Bundle;
  const bytes = bundle.files.reduce((n, f) => n + f.content.length, 0);
  if (bytes <= CACHEABLE_BYTES) {
    if (bundles.size >= MAX_CACHED) {
      bundles.delete(bundles.keys().next().value as string);
    }
    bundles.set(cacheKey, bundle);
  }
  return bundle;
}

/** The live version's tools, for a caller holding a valid key. */
export async function resolveForGateway(db: Db, body: Record<string, unknown>) {
  const key = await verifyAccessKey(db, body["serverId"], body["accessKey"]);
  const serverId = body["serverId"] as string;
  const bundle = await loadBundle(db, serverId, key.liveVersion);
  if (!bundle) throw invalidKey();
  return {
    version: key.liveVersion,
    tools: bundle.tools.map((t) => ({
      name: t.definition.name,
      description: t.definition.description,
      inputSchema: t.definition.inputSchema,
    })),
  };
}

/** What an agent reads after a call: the answer, or what went wrong. */
function textOf(result: CallResult): string {
  const note = result.truncated ? "\n[output was cut short]" : "";
  if (result.kind === "rest")
    return `HTTP ${result.status}\n${result.body}${note}`;
  return `${result.body}${note}`;
}

/** Runs one tool of a pinned version for a caller holding a valid key. */
export async function callForGateway(
  db: Db,
  body: Record<string, unknown>,
): Promise<{ isError: boolean; text: string }> {
  const key = await verifyAccessKey(db, body["serverId"], body["accessKey"]);
  const serverId = body["serverId"] as string;
  const version =
    body["version"] === undefined ? key.liveVersion : body["version"];
  if (!Number.isInteger(version) || (version as number) < 1) {
    throw new AppError(400, "invalid_input", "version must be a whole number");
  }
  const toolName = body["tool"];
  const args = body["arguments"] ?? {};
  if (typeof toolName !== "string") {
    throw new AppError(400, "invalid_input", "tool must be a name");
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new AppError(400, "invalid_input", "arguments must be an object");
  }
  if (
    exceedsDepth(args, MAX_ARGUMENT_DEPTH) ||
    JSON.stringify(args).length > MAX_ARGUMENT_BYTES
  ) {
    return { isError: true, text: "the arguments are too large or too deep" };
  }
  const bundle = await loadBundle(db, serverId, version as number);
  if (!bundle) throw new AppError(404, "version_not_found", "no such version");
  const tool = bundle.tools.find((t) => t.name === toolName);
  if (!tool) throw new AppError(404, "tool_not_found", "no such tool");

  try {
    const result = await runDefinition(
      db,
      {
        owner: `key:${key.keyId}`,
        workspaceId: async () => key.workspaceId,
        files: async () => bundle.files,
        requirements: bundle.requirements,
      },
      tool.definition,
      tool.version,
      args as Record<string, unknown>,
    );
    return { isError: !result.ok, text: textOf(result) };
  } catch (e) {
    // The agent should see what to fix (bad arguments, a service that is down).
    if (e instanceof AppError) {
      const issues = e.issues.map((i) => `${i.path}: ${i.message}`).join("; ");
      return {
        isError: true,
        text: issues ? `${e.message} (${issues})` : e.message,
      };
    }
    throw e;
  }
}
