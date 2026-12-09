import { Ajv } from "ajv";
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

const ajv = new Ajv({ strict: false });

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
    }
  });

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
    bodyContentType: z.string().nullable(),
  }),
  z.object({
    kind: z.literal("python"),
    /** Path of the uploaded file inside the server, for example `utils.py`. */
    file: z.string().min(1),
    function: z.string().min(1),
  }),
]);

export const toolDefinitionSchema = z.object({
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
});

export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;
