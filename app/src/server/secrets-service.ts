import { randomUUID } from "node:crypto";
import { and, asc, eq } from "drizzle-orm";
import { z } from "zod";
import type { ToolDefinition } from "../shared/tool-definition";
import type { Db } from "./db";
import { schema } from "./db";
import { AppError, notFound, type Issue } from "./errors";
import { assertMember, type Caller } from "./services";
import {
  masterKeyCheck,
  open,
  publicMetaOf,
  seal,
  secretPayloadSchema,
  type SecretPayload,
} from "./vault";

const { secrets, servers, toolVersions, tools } = schema;

/** What may be shown about a secret. There is deliberately no field for the value. */
export interface SecretInfo {
  id: string;
  name: string;
  type: string;
  publicMeta: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
  /** Names of tools (active or removed) that currently point at this secret. */
  usedBy: string[];
}

const nameSchema = z
  .string()
  .regex(
    /^[a-z0-9][a-z0-9_-]{0,63}$/,
    "name must be lower case letters, digits, '_' or '-', starting with a letter or digit (max 64)",
  );

const createSchema = z.object({
  name: nameSchema,
  secret: secretPayloadSchema,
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
  // The message names the field, never the value that was sent.
  throw new AppError(
    400,
    "invalid_input",
    issues
      .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
      .join("; "),
    issues,
  );
}

/** Which tools in a workspace point at which secret, by current version. */
async function usageByName(db: Db, workspaceId: string) {
  const rows = await db
    .select({ tool: tools, definition: toolVersions.definition })
    .from(tools)
    .innerJoin(servers, eq(tools.serverId, servers.id))
    .innerJoin(
      toolVersions,
      and(
        eq(toolVersions.toolId, tools.id),
        eq(toolVersions.version, tools.currentVersion),
      ),
    )
    .where(eq(servers.workspaceId, workspaceId));
  const used = new Map<string, string[]>();
  for (const { tool, definition } of rows) {
    const ref = (definition as ToolDefinition).authRef;
    if (ref) used.set(ref, [...(used.get(ref) ?? []), tool.name]);
  }
  return used;
}

function info(row: typeof secrets.$inferSelect, usedBy: string[]): SecretInfo {
  return {
    id: row.id,
    name: row.name,
    type: row.type,
    publicMeta: row.publicMeta as Record<string, unknown>,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    usedBy,
  };
}

export async function createSecret(
  db: Db,
  caller: Caller,
  workspaceId: string,
  input: unknown,
): Promise<SecretInfo> {
  await assertMember(db, caller, workspaceId);
  const { name, secret } = parseOrThrow(createSchema, input);
  const [existing] = await db
    .select({ id: secrets.id })
    .from(secrets)
    .where(and(eq(secrets.workspaceId, workspaceId), eq(secrets.name, name)));
  if (existing) {
    throw new AppError(
      409,
      "name_taken",
      `a secret named '${name}' already exists`,
      [{ path: "name", message: "must be unique within a workspace" }],
    );
  }
  const sealed = seal(workspaceId, name, secret);
  const [row] = await db
    .insert(secrets)
    .values({
      id: randomUUID(),
      workspaceId,
      name,
      type: secret.type,
      publicMeta: publicMetaOf(secret),
      ...sealed,
      createdBy: caller.userId,
    })
    .returning();
  return info(row!, []);
}

export async function listSecrets(
  db: Db,
  caller: Caller,
  workspaceId: string,
): Promise<SecretInfo[]> {
  await assertMember(db, caller, workspaceId);
  const rows = await db
    .select()
    .from(secrets)
    .where(eq(secrets.workspaceId, workspaceId))
    .orderBy(asc(secrets.name));
  const used = await usageByName(db, workspaceId);
  return rows.map((r) => info(r, used.get(`secret:${r.name}`) ?? []));
}

/** Replaces a secret's value. Tools keep pointing at it by name. */
export async function rotateSecret(
  db: Db,
  caller: Caller,
  workspaceId: string,
  name: string,
  input: unknown,
): Promise<SecretInfo> {
  await assertMember(db, caller, workspaceId);
  const { secret } = parseOrThrow(
    z.object({ secret: secretPayloadSchema }),
    input,
  );
  const [row] = await db
    .update(secrets)
    .set({
      type: secret.type,
      publicMeta: publicMetaOf(secret),
      ...seal(workspaceId, name, secret),
      updatedAt: new Date(),
    })
    .where(and(eq(secrets.workspaceId, workspaceId), eq(secrets.name, name)))
    .returning();
  if (!row) throw notFound("secret");
  const used = await usageByName(db, workspaceId);
  return info(row, used.get(`secret:${name}`) ?? []);
}

/** Deletes a secret, unless a tool still points at it. */
export async function deleteSecret(
  db: Db,
  caller: Caller,
  workspaceId: string,
  name: string,
): Promise<{ deleted: true }> {
  await assertMember(db, caller, workspaceId);
  return db.transaction(async (tx) => {
    // Lock the secret first: a tool being saved that points at it holds a
    // shared lock until it is committed, so the usage check below sees it.
    const [row] = await tx
      .select({ id: secrets.id })
      .from(secrets)
      .where(and(eq(secrets.workspaceId, workspaceId), eq(secrets.name, name)))
      .for("update");
    if (!row) throw notFound("secret");
    const used =
      (await usageByName(tx, workspaceId)).get(`secret:${name}`) ?? [];
    if (used.length > 0) {
      throw new AppError(
        409,
        "secret_in_use",
        `secret '${name}' is still used by: ${used.join(", ")}`,
      );
    }
    await tx.delete(secrets).where(eq(secrets.id, row.id));
    return { deleted: true as const };
  });
}

/**
 * Decrypts a secret for use in an outgoing call. This is for server-side
 * execution only and is never exposed through an API.
 */
export async function resolveSecret(
  db: Db,
  workspaceId: string,
  authRef: string,
): Promise<SecretPayload> {
  const name = authRef.slice("secret:".length);
  const [row] = await db
    .select()
    .from(secrets)
    .where(and(eq(secrets.workspaceId, workspaceId), eq(secrets.name, name)));
  if (!row) throw notFound("secret");
  try {
    return open(workspaceId, name, row);
  } catch {
    // Wrong VAULT_MASTER_KEY, or the stored value was changed. Say so plainly,
    // and nothing else: the reason must never include the value.
    throw new AppError(
      500,
      "secret_unreadable",
      `the stored secret '${name}' could not be decrypted (wrong VAULT_MASTER_KEY, or the stored data was damaged)`,
    );
  }
}

/**
 * Checks, when the app starts, that the vault key can be used and that it is
 * the key the stored secrets were sealed with. Without this a missing or wrong
 * `VAULT_MASTER_KEY` only shows later, as a generic failure on the first
 * credential someone uses, and a wrong key would quietly seal new secrets with
 * a key that cannot open the old ones.
 */
export async function assertVaultKey(db: Db): Promise<void> {
  masterKeyCheck();
  const [row] = await db.select().from(secrets).limit(1);
  if (!row) return;
  try {
    open(row.workspaceId, row.name, row);
  } catch {
    throw new Error(
      "VAULT_MASTER_KEY does not match the key the stored secrets were sealed with (or the stored data was damaged); refusing to start",
    );
  }
}
