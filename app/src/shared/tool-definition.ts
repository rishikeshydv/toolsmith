import Ajv2020 from "ajv/dist/2020.js";
import { z } from "zod";
import { exceedsDepth } from "./depth";

/** Execution types a tool can have. More arrive in later milestones. */
export const EXECUTION_TYPES = ["rest", "python", "mcp"] as const;

/**
 * Credentials never live in a tool definition. `authRef` points at an entry
 * in the secrets vault (built in M3) using this form, for example
 * `secret:github-token`. Anything else is rejected, so a pasted raw key
 * cannot be stored by accident.
 */
const AUTH_REF_PATTERN = /^secret:[a-z0-9][a-z0-9_-]{0,63}$/;

// JSON Schema 2020-12, the dialect models and MCP clients expect (it is also
// what makes `prefixItems`, used for fixed-length tuples, mean something).
const ajv = new Ajv2020({ strict: false });

/** A pattern is usable if it compiles in unicode mode, or without it (`\:` is only valid without). */
function compiles(pattern: string): boolean {
  for (const flags of ["u", ""]) {
    try {
      new RegExp(pattern, flags);
      return true;
    } catch {
      /* try the next mode */
    }
  }
  return false;
}

/** Keywords whose value is plain data, never a nested schema. */
const PATTERN_DATA_KEYWORDS = new Set([
  "enum",
  "const",
  "default",
  "example",
  "examples",
]);
/** Keywords whose value maps names to schemas, so its keys are names. */
const PATTERN_SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/**
 * Finds a `pattern` that is not a valid regular expression, in the places
 * where a schema keyword can be. Literal data (`default`, `example`, ...) and
 * `x-` extensions may hold a key called `pattern` that is just data.
 */
function findBadPattern(
  node: unknown,
  at: string,
  asMap = false,
): { path: string; pattern: string } | null {
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const hit = findBadPattern(node[i], `${at}[${i}]`);
      if (hit) return hit;
    }
  } else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      const here = at ? `${at}.${key}` : key;
      if (!asMap && (PATTERN_DATA_KEYWORDS.has(key) || key.startsWith("x-"))) {
        continue;
      }
      if (!asMap && key === "pattern" && typeof value === "string") {
        if (!compiles(value)) return { path: here, pattern: value };
      } else if (
        !asMap &&
        key === "patternProperties" &&
        typeof value === "object" &&
        value !== null
      ) {
        for (const p of Object.keys(value)) {
          if (!compiles(p)) return { path: `${here}.${p}`, pattern: p };
        }
      }
      const hit = findBadPattern(
        value,
        here,
        !asMap && PATTERN_SCHEMA_MAPS.has(key),
      );
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * A NUL character (U+0000) or an unpaired surrogate half. Both are legal in a
 * JSON text, but neither can be stored in a database, so they are refused up
 * front with a place to fix, instead of failing later inside an insert.
 */
const UNSTORABLE =
  // eslint-disable-next-line no-control-regex -- matching NUL is the point.
  /\u0000|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

export const UNSTORABLE_MESSAGE =
  "contains a NUL or an unpaired surrogate character, which cannot be stored";

/** Where the first such character is, as a dotted path, or null if there is none. */
export function findUnstorable(node: unknown, at = ""): string | null {
  if (typeof node === "string") return UNSTORABLE.test(node) ? at : null;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      const hit = findUnstorable(node[i], `${at}[${i}]`);
      if (hit !== null) return hit;
    }
  } else if (typeof node === "object" && node !== null) {
    for (const [key, value] of Object.entries(node)) {
      const here = at ? `${at}.${key}` : key;
      if (UNSTORABLE.test(key)) return here;
      const hit = findUnstorable(value, here);
      if (hit !== null) return hit;
    }
  }
  return null;
}

const inputSchema = z
  .record(z.string(), z.unknown())
  .superRefine((schema, ctx) => {
    // First of all: the checks below walk the schema recursively.
    if (exceedsDepth(schema, MAX_DEFINITION_DEPTH)) {
      ctx.addIssue({
        code: "custom",
        message: `inputSchema is nested more than ${MAX_DEFINITION_DEPTH} levels deep`,
      });
      return;
    }
    if (schema["type"] !== "object") {
      ctx.addIssue({
        code: "custom",
        message: 'inputSchema must be a JSON Schema with "type": "object"',
      });
      return;
    }
    // Check the declared dialect first: asking the validator about an
    // unknown one throws instead of answering.
    const declared = schema["$schema"];
    if (
      declared !== undefined &&
      (typeof declared !== "string" || !SCHEMA_DIALECT.test(declared))
    ) {
      ctx.addIssue({
        code: "custom",
        message: `inputSchema declares $schema ${JSON.stringify(declared)}, but only JSON Schema 2020-12 is supported`,
      });
      return;
    }
    let valid = false;
    try {
      valid = ajv.validateSchema(schema) as boolean;
    } catch (e) {
      ctx.addIssue({
        code: "custom",
        message: `inputSchema cannot be checked: ${e instanceof Error ? e.message : "unknown error"}`,
      });
      return;
    }
    if (!valid) {
      ctx.addIssue({
        code: "custom",
        message: `inputSchema is not valid JSON Schema: ${ajv.errorsText(ajv.errors)}`,
      });
      return;
    }
    const bad = findBadPattern(schema, "");
    if (bad) {
      ctx.addIssue({
        code: "custom",
        message: `inputSchema has a pattern that is not a valid regular expression at ${bad.path}`,
      });
      return;
    }
    const reference = findBadReference(schema);
    if (reference) {
      ctx.addIssue({ code: "custom", message: `inputSchema ${reference}` });
    }
  });

const SCHEMA_DIALECT = /^https:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/;

/** Reads an own property only, so inherited names such as `constructor` never resolve. */
function ownProp(node: unknown, key: string): unknown {
  if (Array.isArray(node)) {
    return /^(0|[1-9]\d*)$/.test(key) && Object.hasOwn(node, key)
      ? node[Number(key)]
      : undefined;
  }
  return typeof node === "object" && node !== null && Object.hasOwn(node, key)
    ? (node as Record<string, unknown>)[key]
    : undefined;
}

/**
 * A saved schema must be usable when the tool is called, and calling checks
 * it by compiling it. So: only the dialect this app speaks may be declared,
 * and a `$ref` must point inside the schema itself and at something that
 * exists (remote or dangling references make every call fail).
 */
/** Keywords whose value is plain data, never a nested schema. */
const DATA_KEYWORDS = new Set([
  "enum",
  "const",
  "default",
  "example",
  "examples",
]);
/** Keywords whose value maps names to schemas. */
const SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/**
 * Keywords that give a schema an identity. Their names stay registered in the
 * checker after a call, so one user's schema could break another's; they are
 * not needed, because references inside one schema are plain `#/...` paths.
 */
const IDENTIFIER_KEYWORDS = new Set([
  "$id",
  "$anchor",
  "$dynamicAnchor",
  "$dynamicRef",
  "$recursiveAnchor",
  "$recursiveRef",
]);

function findBadReference(schema: Record<string, unknown>): string | null {
  const declared = schema["$schema"];
  if (
    declared !== undefined &&
    (typeof declared !== "string" || !SCHEMA_DIALECT.test(declared))
  ) {
    return `declares $schema ${JSON.stringify(declared)}, but only JSON Schema 2020-12 is supported`;
  }
  // `asMap`: this object maps names to schemas (`properties`), so its keys are
  // names, not keywords. Literal data (`default`, `example`, ...) is never a schema.
  const walk = (node: unknown, at: string, asMap = false): string | null => {
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i += 1) {
        const hit = walk(node[i], `${at}[${i}]`);
        if (hit) return hit;
      }
    } else if (typeof node === "object" && node !== null) {
      for (const [key, value] of Object.entries(node)) {
        const here = at ? `${at}.${key}` : key;
        if (!asMap && (DATA_KEYWORDS.has(key) || key.startsWith("x-"))) {
          continue;
        }
        if (!asMap && IDENTIFIER_KEYWORDS.has(key)) {
          return `uses ${key} (${here}), which is not supported; refer to a shared part with a plain $ref such as "#/$defs/name"`;
        }
        if (!asMap && key === "$ref" && typeof value === "string") {
          if (!value.startsWith("#")) {
            return `has a $ref to something outside the schema (${here}); only references inside it are supported`;
          }
          let target: unknown = schema;
          for (const raw of value
            .slice(1)
            .split("/")
            .filter((p, i) => !(i === 0 && p === ""))) {
            let part: string;
            try {
              part = decodeURIComponent(raw);
            } catch {
              return `has a $ref that is not a valid pointer (${here})`;
            }
            target = ownProp(
              target,
              part.replace(/~1/g, "/").replace(/~0/g, "~"),
            );
          }
          if (value !== "#" && target === undefined) {
            return `has a $ref that points at nothing (${here}: ${value})`;
          }
        }
        const hit = walk(value, here, !asMap && SCHEMA_MAPS.has(key));
        if (hit) return hit;
      }
    }
    return null;
  };
  return walk(schema, "");
}

/** The biggest a stored tool definition may be, as JSON. */
const MAX_DEFINITION_BYTES = 1024 * 1024;
const MAX_DEFINITION_DEPTH = 1500;

/**
 * Where a tool came from and how to reach it, so an imported tool does not
 * forget its upstream. Never holds credentials. Hand-built tools have none.
 */
const sourceSchema = z.discriminatedUnion("kind", [
  z.object({
    /** `openapi` for imported operations, `rest` for tools built by hand. Same fields. */
    kind: z.enum(["openapi", "rest"]),
    method: z.enum([
      "get",
      "put",
      "post",
      "delete",
      "options",
      "head",
      "patch",
      "trace",
    ]),
    /** Path template as written in the spec, for example `/pets/{petId}`. */
    path: z.string().startsWith("/"),
    /** Base URL from the spec (server variables filled with their defaults), if any. */
    serverUrl: z.string().nullable(),
    /** Which input properties go in the path or query string; the rest of the call is `body`. */
    parameters: z.array(
      z.object({ name: z.string(), in: z.enum(["path", "query"]) }),
    ),
    /** Input property that carries the request body, if the operation has one. */
    bodyProperty: z.string().nullable(),
    /** A media type such as `application/json`; no line breaks or odd characters, because it becomes a header. */
    bodyContentType: z
      .string()
      .regex(
        /^[A-Za-z0-9!#$&^_.+*-]+\/[A-Za-z0-9!#$&^_.+*-]+(;[ -~]*)?$/,
        "bodyContentType must be a media type such as application/json",
      )
      .nullable(),
  }),
  z.object({
    kind: z.literal("mcp"),
    /** Address of the upstream MCP server (Streamable HTTP). No credentials in it. */
    upstreamUrl: z.string().min(1).max(2000),
    /** The upstream's own name for the tool, which is what a call is forwarded as. */
    upstreamTool: z.string().min(1).max(200),
  }),
  z.object({
    kind: z.literal("python"),
    /** Path of the uploaded file inside the server, for example `utils.py`. */
    file: z.string().min(1),
    function: z.string().min(1),
  }),
]);

/**
 * Looks for a credential written into a tool's URL: `user:password@host`, or a
 * query parameter that carries one. The URL is parsed (so `api%5Fkey` is read as
 * `api_key`), and any parameter whose name looks like a credential (it contains
 * key, token, secret, pass, pwd, auth, credential, signature, session, bearer
 * or jwt, or is `sig`) must have no literal value: only empty, or exactly one
 * `{placeholder}` that the tool fills from an input. Credentials belong in the
 * vault; a URL is stored in every saved version of the tool and shown in answers.
 */
const CREDENTIAL_NAME =
  /key|token|secret|pass|pwd|auth|credential|signature|session|bearer|jwt/;
const PLACEHOLDER = /^\{[^{}]+\}$/;

function literalCredentialParam(url: URL): boolean {
  for (const [name, value] of url.searchParams) {
    // A name filled in from an input could be made into `api_key` at call time.
    if (name.includes("{")) return true;
    const plain = name.toLowerCase().replace(/[-_.\s]/g, "");
    if (!(CREDENTIAL_NAME.test(plain) || plain === "sig")) continue;
    if (value !== "" && !PLACEHOLDER.test(value)) return true;
  }
  return false;
}

export function credentialInUrl(
  serverUrl: string | null,
  path: string,
): "serverUrl" | "path" | null {
  if (serverUrl) {
    try {
      const url = new URL(serverUrl);
      if (url.username || url.password) return "serverUrl";
      if (literalCredentialParam(url)) return "serverUrl";
    } catch {
      // not a URL: the call will say so; nothing to look for here
    }
  }
  try {
    if (literalCredentialParam(new URL(`http://placeholder.invalid${path}`))) {
      return "path";
    }
  } catch {
    // not a path a URL can be made of: the call will say so
  }
  // The call joins the two into one URL: a base ending in "?" and a path
  // starting "&api_key=..." make a credential neither part shows by itself.
  if (serverUrl) {
    try {
      const joined = new URL(serverUrl.replace(/\/+$/, "") + path);
      if (literalCredentialParam(joined)) return "path";
    } catch {
      // the call will say so
    }
  }
  return null;
}

export const toolDefinitionSchema = z
  .object({
    name: z
      .string()
      .regex(
        /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/,
        "name must start with a letter and use only letters, digits, '_' or '-' (max 64 characters)",
      ),
    description: z
      .string()
      .trim()
      .min(1, "description is required")
      .max(1024, "description must be at most 1024 characters"),
    inputSchema,
    executionType: z.enum(EXECUTION_TYPES, {
      error: `executionType must be one of: ${EXECUTION_TYPES.join(", ")}`,
    }),
    authRef: z
      .string()
      .regex(
        AUTH_REF_PATTERN,
        "authRef must be a vault reference like 'secret:my-key', never a credential",
      )
      .nullable(),
    source: sourceSchema.optional(),
  })
  .superRefine((def, ctx) => {
    if (exceedsDepth(def, MAX_DEFINITION_DEPTH)) {
      ctx.addIssue({
        code: "custom",
        message: `the tool definition is nested more than ${MAX_DEFINITION_DEPTH} levels deep`,
      });
      return;
    }
    if (JSON.stringify(def).length > MAX_DEFINITION_BYTES) {
      ctx.addIssue({
        code: "custom",
        message: "the tool definition is larger than 1 MB",
      });
      return;
    }
    if (def.executionType === "mcp" && def.source?.kind !== "mcp") {
      ctx.addIssue({
        code: "custom",
        path: ["source"],
        message:
          "an mcp tool needs a source with the upstream address and tool",
      });
      return;
    }
    if (def.source?.kind === "mcp") {
      const field = credentialInUrl(def.source.upstreamUrl, "");
      if (field !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["source", "upstreamUrl"],
          message:
            "put credentials in the vault, not in the upstream address (no user:password@ and no api_key=value in it)",
        });
        return;
      }
    }
    if (def.source?.kind === "rest" || def.source?.kind === "openapi") {
      const field = credentialInUrl(def.source.serverUrl, def.source.path);
      if (field !== null) {
        ctx.addIssue({
          code: "custom",
          path: ["source", field],
          message:
            "put credentials in the vault, not in the URL (no user:password@ and no api_key=value in it)",
        });
        return;
      }
    }
    const hit = findUnstorable(def);
    if (hit !== null) {
      ctx.addIssue({
        code: "custom",
        path: hit === "" ? [] : hit.split("."),
        message: UNSTORABLE_MESSAGE,
      });
    }
  });

export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;
