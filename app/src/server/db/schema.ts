import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

// --- Auth tables (shape required by Better Auth; an organization is a workspace) ---

export const user = pgTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: boolean("email_verified").notNull().default(false),
  image: text("image"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const session = pgTable("session", {
  id: text("id").primaryKey(),
  expiresAt: timestamp("expires_at").notNull(),
  token: text("token").notNull().unique(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  activeOrganizationId: text("active_organization_id"),
});

export const account = pgTable("account", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  providerId: text("provider_id").notNull(),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  accessToken: text("access_token"),
  refreshToken: text("refresh_token"),
  idToken: text("id_token"),
  accessTokenExpiresAt: timestamp("access_token_expires_at"),
  refreshTokenExpiresAt: timestamp("refresh_token_expires_at"),
  scope: text("scope"),
  password: text("password"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const verification = pgTable("verification", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

export const organization = pgTable("organization", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  slug: text("slug").unique(),
  logo: text("logo"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  metadata: text("metadata"),
});

export const member = pgTable("member", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  userId: text("user_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
  role: text("role").notNull().default("member"),
  createdAt: timestamp("created_at").notNull().defaultNow(),
});

export const invitation = pgTable("invitation", {
  id: text("id").primaryKey(),
  organizationId: text("organization_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" }),
  email: text("email").notNull(),
  role: text("role"),
  status: text("status").notNull().default("pending"),
  expiresAt: timestamp("expires_at").notNull(),
  createdAt: timestamp("created_at").notNull().defaultNow(),
  inviterId: text("inviter_id")
    .notNull()
    .references(() => user.id, { onDelete: "cascade" }),
});

// --- Registry: workspace -> servers -> tools -> versions ---

/** Settings of one workspace that are not part of sign-in. A missing row means every default. */
export const workspaceSettings = pgTable("workspace_settings", {
  workspaceId: text("workspace_id")
    .primaryKey()
    .references(() => organization.id, { onDelete: "cascade" }),
  /** Whether imports may send skipped functions to a model for suggestions. Off by default. */
  suggestionsEnabled: boolean("suggestions_enabled").notNull().default(false),
  updatedAt: timestamp("updated_at").notNull().defaultNow(),
});

/** Suggestions a person rejected: the same source on the same server is not suggested again. */
export const rejectedSuggestions = pgTable(
  "rejected_suggestions",
  {
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.serverId, t.key] })],
);

export const servers = pgTable(
  "servers",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** The published version that answers calls; null while unpublished. Rollback changes only this. */
    liveVersion: integer("live_version"),
    /** Pinned Python dependencies (`name==version`), copied into each published version. */
    requirements: jsonb("requirements")
      .notNull()
      .default(sql`'[]'::jsonb`),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [index("servers_workspace_idx").on(t.workspaceId)],
);

/**
 * One row per publish: an immutable snapshot (tool definitions with secret
 * references, the Python files, the pinned dependencies). Never updated.
 */
export const serverVersions = pgTable(
  "server_versions",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    bundle: jsonb("bundle").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("server_versions_server_version_unique").on(t.serverId, t.version),
  ],
);

/** Keys that let an agent client call one published server. Only a hash is kept. */
export const accessKeys = pgTable(
  "access_keys",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /** First characters of the key, so a person can tell keys apart. */
    prefix: text("prefix").notNull(),
    /** SHA-256 (hex) of the whole key. */
    keyHash: text("key_hash").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    revokedAt: timestamp("revoked_at"),
    lastUsedAt: timestamp("last_used_at"),
  },
  (t) => [
    unique("access_keys_hash_unique").on(t.keyHash),
    index("access_keys_server_idx").on(t.serverId),
  ],
);

export const tools = pgTable(
  "tools",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    /** Copy of the current definition's name, so uniqueness is enforced by the database. */
    name: text("name").notNull(),
    currentVersion: integer("current_version").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    /** Set when a tool is removed; it can be restored. Removed tools keep their history. */
    removedAt: timestamp("removed_at"),
    /** `suggested` while a model-suggested tool waits to be accepted; null for every other tool. */
    suggestionState: text("suggestion_state"),
    /** What the suggestion step said about a suggested tool made from a private function. */
    suggestionNote: text("suggestion_note"),
    /** Hash of the source text the suggestion was made from. */
    suggestionKey: text("suggestion_key"),
    /** `private` when the suggestion came from a private function, else `unmapped`. */
    suggestionKind: text("suggestion_kind"),
    /** A change proposed for a live tool (for example by a refresh); it waits to be accepted. */
    pendingDefinition: jsonb("pending_definition"),
    /** Hash of the proposed change, so a rejected change is not proposed again. */
    pendingKey: text("pending_key"),
    /** Hash of the shape (description and inputs) an upstream last gave this tool, so a local edit is not mistaken for an upstream change. */
    upstreamHash: text("upstream_hash"),
  },
  // The name rule covers only tools that are not removed, so a name can be reused.
  (t) => [
    uniqueIndex("tools_server_name_active_unique")
      .on(t.serverId, t.name)
      .where(sql`${t.removedAt} is null`),
  ],
);

/** Append-only: a save inserts a new row and never changes an old one. */
export const toolVersions = pgTable(
  "tool_versions",
  {
    id: text("id").primaryKey(),
    toolId: text("tool_id")
      .notNull()
      .references(() => tools.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    definition: jsonb("definition").notNull(),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [unique("tool_versions_tool_version_unique").on(t.toolId, t.version)],
);

/**
 * The secrets vault. The credential itself exists only as `ciphertext`
 * (AES-256-GCM); `public_meta` holds non-secret facts such as the header name.
 * Tools refer to a secret by name (`secret:<name>`), never by value.
 */
export const secrets = pgTable(
  "secrets",
  {
    id: text("id").primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    type: text("type").notNull(),
    publicMeta: jsonb("public_meta").notNull(),
    ciphertext: text("ciphertext").notNull(),
    iv: text("iv").notNull(),
    tag: text("tag").notNull(),
    keyVersion: integer("key_version").notNull().default(1),
    createdBy: text("created_by")
      .notNull()
      .references(() => user.id),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [unique("secrets_workspace_name_unique").on(t.workspaceId, t.name)],
);

/**
 * A Try Chat conversation on one server. `messages` is the conversation in
 * the model API's own format, kept exactly as exchanged so it can be sent back
 * (including the model's thinking blocks, which must not be altered).
 */
export const chatRuns = pgTable(
  "chat_runs",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id),
    model: text("model").notNull(),
    messages: jsonb("messages").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
    updatedAt: timestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [index("chat_runs_server_idx").on(t.serverId)],
);

/** One entry per tool call made during a chat, in order, with what was sent and received. */
export const chatTrace = pgTable(
  "chat_trace",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => chatRuns.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    /** Which user message this call belongs to (1, 2, ...). */
    turn: integer("turn").notNull(),
    data: jsonb("data").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [unique("chat_trace_run_seq_unique").on(t.runId, t.seq)],
);

/** Source files uploaded with an import (Python), kept so tools can be run later. */
export const serverFiles = pgTable(
  "server_files",
  {
    id: text("id").primaryKey(),
    serverId: text("server_id")
      .notNull()
      .references(() => servers.id, { onDelete: "cascade" }),
    path: text("path").notNull(),
    content: text("content").notNull(),
    createdAt: timestamp("created_at").notNull().defaultNow(),
  },
  (t) => [unique("server_files_server_path_unique").on(t.serverId, t.path)],
);
