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
});

export type ToolDefinition = z.infer<typeof toolDefinitionSchema>;
