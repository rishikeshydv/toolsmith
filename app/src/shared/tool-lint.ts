import type { ToolDefinition } from "./tool-definition";

/** A reason a tool may be hard for a model to use well. Never blocks saving. */
export interface LintWarning {
  code:
    | "generic_description"
    | "short_description"
    | "untyped_input"
    | "undescribed_inputs"
    | "generic_name"
    | "not_callable";
  /** The part of the tool to look at, such as `description` or `inputSchema.limit`. */
  field: string;
  message: string;
}

const GENERIC_DESCRIPTION =
  /^(calls \w+\.?|(get|put|post|delete|patch|head|options|trace) \/\S*)$/i;
const GENERIC_NAME =
  /^(op_.*|tool\d*|test\d*|foo|bar|baz|do_?it|run|call|func(tion)?\d*|untitled\d*)$/i;
const TYPE_HINTS = ["type", "anyOf", "oneOf", "allOf", "enum", "const", "$ref"];

/**
 * Flags the common reasons a tool is weak: a missing or generic description,
 * inputs with no type or no explanation, a throwaway name, or a REST tool
 * that has nowhere to send its request. Used live in the editor and by the API.
 */
export function lintTool(def: ToolDefinition): LintWarning[] {
  const warnings: LintWarning[] = [];
  const description = def.description.trim();

  if (GENERIC_DESCRIPTION.test(description)) {
    warnings.push({
      code: "generic_description",
      field: "description",
      message:
        "The description is a placeholder. Say what the tool does and when a model should use it.",
    });
  } else if (description.length < 20) {
    warnings.push({
      code: "short_description",
      field: "description",
      message:
        "The description is very short. Say what the tool does, what it needs, and what it returns.",
    });
  }

  if (GENERIC_NAME.test(def.name)) {
    warnings.push({
      code: "generic_name",
      field: "name",
      message: `'${def.name}' says little about what the tool does. A clear verb and noun, like get_order, helps a model choose it.`,
    });
  }

  const properties = (def.inputSchema["properties"] ?? {}) as Record<
    string,
    unknown
  >;
  const names = Object.keys(properties);
  let undescribed = 0;
  for (const name of names) {
    const prop = properties[name];
    const isObject = typeof prop === "object" && prop !== null;
    const typed = isObject && TYPE_HINTS.some((k) => k in (prop as object));
    if (!typed) {
      warnings.push({
        code: "untyped_input",
        field: `inputSchema.${name}`,
        message: `Input '${name}' has no type, so a model has to guess what to send.`,
      });
    }
    if (
      !isObject ||
      typeof (prop as { description?: unknown }).description !== "string" ||
      !(prop as { description: string }).description.trim()
    ) {
      undescribed += 1;
    }
  }
  if (undescribed > 0) {
    warnings.push({
      code: "undescribed_inputs",
      field: "inputSchema",
      message: `${undescribed} of ${names.length} input${names.length === 1 ? "" : "s"} ${undescribed === 1 ? "has" : "have"} no description.`,
    });
  }

  if (def.executionType === "rest") {
    const source = def.source;
    const ready =
      (source?.kind === "openapi" || source?.kind === "rest") &&
      !!source.serverUrl;
    if (!ready) {
      warnings.push({
        code: "not_callable",
        field: "source",
        message: "No base URL is set, so this tool cannot be called yet.",
      });
    }
  } else if (def.executionType === "python" && def.source?.kind !== "python") {
    warnings.push({
      code: "not_callable",
      field: "source",
      message:
        "No Python file and function are set, so this tool cannot be called yet.",
    });
  }

  return warnings;
}
