import Ajv2020 from "ajv/dist/2020.js";
import { z } from "zod";

/** Execution types a tool can have. More arrive in later milestones. */
export const EXECUTION_TYPES = ["rest", "python"] as const;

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
    if (schema["type"] !== "object") {
      ctx.addIssue({
        code: "custom",
        message: 'inputSchema must be a JSON Schema with "type": "object"',
      });
      return;
    }
    if (!ajv.validateSchema(schema)) {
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
    }
  });

/**
 * Where a tool came from and how to reach it, so an imported tool does not
 * forget its upstream. Never holds credentials. Hand-built tools have none.
 */
const sourceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("openapi"),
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
    bodyContentType: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("python"),
    /** Path of the uploaded file inside the server, for example `utils.py`. */
    file: z.string().min(1),
    function: z.string().min(1),
  }),
]);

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
