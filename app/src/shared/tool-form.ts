import type { ToolDefinition } from "./tool-definition";

/**
 * Converts between what the builder form edits (named fields and a table of
 * inputs) and the tool definition that is stored. Keeping this as plain code
 * means the form never asks anyone to write JSON, and the round trip can be
 * tested without a browser.
 */

export type InputType =
  "string" | "number" | "integer" | "boolean" | "array" | "object" | "custom";
export type InputLocation = "path" | "query" | "body" | "none";
export type Method =
  "get" | "post" | "put" | "patch" | "delete" | "head" | "options" | "trace";

export const SIMPLE_TYPES: InputType[] = [
  "string",
  "number",
  "integer",
  "boolean",
  "array",
  "object",
];

export interface InputRow {
  /** Stable key for the form; not stored. */
  key: string;
  name: string;
  type: InputType;
  required: boolean;
  description: string;
  /** Where a REST call carries this input. `none` for tools that are not REST. */
  location: InputLocation;
  /** The rest of the input's JSON Schema (enum, format, nested properties, ...), preserved on save. */
  schema: Record<string, unknown>;
}

export interface ToolForm {
  name: string;
  description: string;
  executionType: "rest" | "python" | "mcp";
  /** `secret:<name>` or null. */
  authRef: string | null;
  method: Method;
  serverUrl: string;
  path: string;
  /** Kept as read, so a tool imported with an unusual content type is not changed by editing it. */
  bodyContentType: string;
  /** `openapi` for imported tools, `rest` for hand-built ones; editing never changes it. */
  sourceKind: "openapi" | "rest";
  inputs: InputRow[];
  /** Kept as is for tools the form cannot rebuild (Python tools). */
  preservedSource: ToolDefinition["source"];
}

let counter = 0;
const nextKey = () => `row-${(counter += 1)}`;

export function blankForm(): ToolForm {
  return {
    name: "",
    description: "",
    executionType: "rest",
    authRef: null,
    method: "get",
    serverUrl: "",
    path: "/",
    bodyContentType: "application/json",
    sourceKind: "rest",
    inputs: [],
    preservedSource: undefined,
  };
}

export function blankInput(location: InputLocation = "query"): InputRow {
  return {
    key: nextKey(),
    name: "",
    type: "string",
    required: false,
    description: "",
    location,
    schema: {},
  };
}

/** `/orders/{orderId}/items/{itemId}` gives `["orderId", "itemId"]`. */
export function pathPlaceholders(path: string): string[] {
  return [...path.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
}

function typeOf(schema: Record<string, unknown>): InputType {
  const t = schema["type"];
  const complex = ["anyOf", "oneOf", "allOf", "$ref", "not"].some(
    (k) => k in schema,
  );
  if (
    typeof t === "string" &&
    (SIMPLE_TYPES as string[]).includes(t) &&
    !complex
  )
    return t as InputType;
  return "custom";
}

export function toForm(def: ToolDefinition): ToolForm {
  const form = blankForm();
  form.name = def.name;
  form.description = def.description;
  form.executionType = def.executionType;
  form.authRef = def.authRef;

  const source = def.source;
  const rest =
    source?.kind === "openapi" || source?.kind === "rest" ? source : undefined;
  if (rest) {
    form.method = rest.method;
    form.serverUrl = rest.serverUrl ?? "";
    form.path = rest.path;
    form.bodyContentType = rest.bodyContentType ?? "application/json";
    form.sourceKind = rest.kind;
  } else {
    form.preservedSource = source;
  }

  const properties = (def.inputSchema["properties"] ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const required = new Set((def.inputSchema["required"] ?? []) as string[]);
  for (const [name, raw] of Object.entries(properties)) {
    const schema = typeof raw === "object" && raw !== null ? { ...raw } : {};
    const description =
      typeof schema["description"] === "string" ? schema["description"] : "";
    delete schema["description"];
    let location: InputLocation = "none";
    if (rest) {
      const param = rest.parameters.find((p) => p.name === name);
      location = param
        ? param.in
        : rest.bodyProperty === name
          ? "body"
          : "query";
    }
    form.inputs.push({
      key: nextKey(),
      name,
      type: typeOf(schema),
      required: required.has(name),
      description,
      location,
      schema,
    });
  }
  return form;
}

function propertyOf(row: InputRow): Record<string, unknown> {
  const base: Record<string, unknown> = { ...row.schema };
  if (row.type !== "custom") {
    base["type"] = row.type;
    if (row.type === "array" && base["items"] === undefined)
      base["items"] = { type: "string" };
    if (row.type !== "array") delete base["items"];
    if (row.type !== "object") delete base["properties"];
  }
  if (row.description.trim()) base["description"] = row.description.trim();
  return base;
}

/**
 * Builds the definition to save. It is not validated here; the server's rules
 * decide, and their messages are shown next to the form.
 */
export function fromForm(form: ToolForm): Record<string, unknown> {
  const named = form.inputs.filter((r) => r.name.trim() !== "");
  const properties: Record<string, unknown> = {};
  for (const row of named) properties[row.name.trim()] = propertyOf(row);
  const required = named
    .filter((r) => r.required || r.location === "path")
    .map((r) => r.name.trim());

  const inputSchema: Record<string, unknown> = { type: "object", properties };
  if (required.length > 0) inputSchema["required"] = required;

  let source: unknown = form.preservedSource;
  if (form.executionType === "rest") {
    const body = named.find((r) => r.location === "body");
    source = {
      kind: form.sourceKind,
      method: form.method,
      path: form.path.trim().replace(/^\/+/, "/"),
      serverUrl: form.serverUrl.trim() === "" ? null : form.serverUrl.trim(),
      parameters: named
        .filter((r) => r.location === "path" || r.location === "query")
        .map((r) => ({ name: r.name.trim(), in: r.location })),
      bodyProperty: body ? body.name.trim() : null,
      bodyContentType: body ? form.bodyContentType : null,
    };
  }

  return {
    name: form.name.trim(),
    description: form.description.trim(),
    inputSchema,
    executionType: form.executionType,
    authRef: form.authRef,
    ...(source === undefined ? {} : { source }),
  };
}
