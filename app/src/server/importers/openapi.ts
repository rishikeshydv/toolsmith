import { createHash } from "node:crypto";
import { parseDocument } from "yaml";
import {
  findNul,
  toolDefinitionSchema,
  type ToolDefinition,
} from "../../shared/tool-definition";
import { AppError } from "../errors";
import type { ParsedImport, SkippedItem } from "./report";

type Json = Record<string, unknown>;

const METHODS = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
] as const;
type Method = (typeof METHODS)[number];

/** Stops a spec whose $refs fan out exponentially from filling memory. */
const MAX_EXPANDED_NODES = 20_000;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function invalid(message: string, path: string): AppError {
  return new AppError(400, "invalid_source", `${path}: ${message}`, [
    { path, message },
  ]);
}

/** Thrown inside one operation to skip just that operation. */
class SkipOperation extends Error {}

/** Reads JSON or YAML (JSON is valid YAML) and says where it breaks. */
function parseText(content: string): unknown {
  const doc = parseDocument(content, { prettyErrors: true });
  const err = doc.errors[0];
  if (err) {
    const pos = err.linePos?.[0];
    const where = pos ? `line ${pos.line}, column ${pos.col}` : "document";
    throw invalid(err.message.split("\n")[0] ?? "could not parse", where);
  }
  let value: unknown;
  try {
    value = doc.toJS();
  } catch (e) {
    // YAML "alias bombs" expand a few lines into gigabytes; the parser refuses.
    throw invalid(
      e instanceof Error && /alias/i.test(e.message)
        ? "too many YAML aliases (anchors reused too many times)"
        : "could not read the document",
      "document",
    );
  }
  const nul = findNul(value);
  if (nul !== null) {
    throw invalid(
      "contains a NUL character (\\u0000), which cannot be stored",
      nul || "document",
    );
  }
  return value;
}

/** A $ref that points at nothing, or is not a valid pointer. The spec itself is wrong. */
class InvalidRef extends Error {}

function pointerGet(root: Json, ref: string): unknown {
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    let key: string;
    try {
      key = decodeURIComponent(raw);
    } catch {
      throw new InvalidRef(`$ref is not a valid JSON pointer: ${ref}`);
    }
    key = key.replace(/~1/g, "/").replace(/~0/g, "~");
    if (!isObject(node) && !Array.isArray(node)) return undefined;
    node = (node as Json)[key];
  }
  return node;
}

/** A $ref to another file or URL: valid, but not something this importer follows. */
const EXTERNAL_REF =
  /^(\.{0,2}\/|[a-z][a-z0-9+.-]*:|[^#\s]+\.(ya?ml|json)(#.*)?$)/i;

/** Replaces internal $refs with what they point at, cutting recursion. */
class RefResolver {
  private budget = MAX_EXPANDED_NODES;
  readonly warnings: string[] = [];

  constructor(private readonly root: Json) {}

  startOperation() {
    this.budget = MAX_EXPANDED_NODES;
  }

  resolve(node: unknown, stack: string[] = [], at = ""): unknown {
    if (--this.budget < 0) {
      throw new SkipOperation(
        "schema is too large once its $refs are expanded (limit reached)",
      );
    }
    if (Array.isArray(node)) {
      return node.map((n, i) => this.resolve(n, stack, `${at}[${i}]`));
    }
    if (!isObject(node)) return node;

    const ref = node["$ref"];
    if (typeof ref === "string") {
      if (!ref.startsWith("#")) {
        if (EXTERNAL_REF.test(ref)) {
          throw new SkipOperation(`external $ref is not supported: ${ref}`);
        }
        throw new InvalidRef(`$ref is not a valid JSON pointer: ${ref}`);
      }
      if (!ref.startsWith("#/")) {
        throw new InvalidRef(`$ref is not a valid JSON pointer: ${ref}`);
      }
      if (stack.includes(ref)) {
        this.warnings.push(
          `recursive schema ${ref} was cut at ${at || "root"} (replaced by an open schema)`,
        );
        return {};
      }
      const target = pointerGet(this.root, ref);
      if (target === undefined) {
        throw new InvalidRef(`$ref points at nothing: ${ref}`);
      }
      const siblings = Object.fromEntries(
        Object.entries(node).filter(([key]) => key !== "$ref"),
      );
      const resolved = this.resolve(target, [...stack, ref], at);
      return isObject(resolved) && Object.keys(siblings).length > 0
        ? { ...resolved, ...(this.resolve(siblings, stack, at) as Json) }
        : resolved;
    }

    const out: Json = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = this.resolve(v, stack, at ? `${at}.${k}` : k);
    }
    return out;
  }
}

/** Keywords whose value is plain data (a literal), never a nested schema. */
const DATA_KEYWORDS = new Set([
  "enum",
  "const",
  "default",
  "example",
  "examples",
]);
/** Keywords whose value is a map of names to schemas; the names are not keywords. */
const SCHEMA_MAPS = new Set([
  "properties",
  "patternProperties",
  "$defs",
  "definitions",
  "dependentSchemas",
]);

/**
 * Turns OpenAPI 3.0 schema quirks into plain JSON Schema.
 * `asMap` is set for a map of names to schemas, where a key such as
 * `nullable` is a property called "nullable", not the OpenAPI keyword.
 */
function normalizeSchema(node: unknown, asMap = false): unknown {
  if (Array.isArray(node)) return node.map((n) => normalizeSchema(n));
  if (!isObject(node)) return node;
  const out: Json = {};
  for (const [k, v] of Object.entries(node)) {
    if (!asMap && DATA_KEYWORDS.has(k)) out[k] = v;
    else if (!asMap && SCHEMA_MAPS.has(k)) out[k] = normalizeSchema(v, true);
    else out[k] = normalizeSchema(v);
  }
  if (asMap) return out;

  // 3.0 uses booleans for exclusiveMinimum/Maximum; JSON Schema wants numbers.
  for (const [flag, bound] of [
    ["exclusiveMinimum", "minimum"],
    ["exclusiveMaximum", "maximum"],
  ] as const) {
    if (typeof out[flag] === "boolean") {
      if (out[flag] && typeof out[bound] === "number") {
        out[flag] = out[bound];
        delete out[bound];
      } else {
        delete out[flag];
      }
    }
  }
  // 3.0 `nullable: true` becomes a type that also allows null.
  if (out["nullable"] === true && typeof out["type"] === "string") {
    out["type"] = [out["type"], "null"];
  }
  delete out["nullable"];
  return out;
}

const MAX_NAME = 64;

/**
 * Makes a valid tool name. A name over 64 characters keeps its first 55 and
 * ends with a short hash of the whole name, so two long names that share a
 * prefix stay different, and the same spec always yields the same names.
 */
function safeName(raw: string): string {
  let name = raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  if (!/^[a-zA-Z]/.test(name)) name = `op_${name}`;
  if (name.length <= MAX_NAME) return name;
  const hash = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_NAME - 9)}_${hash}`;
}

function fillServerVariables(server: Json): string {
  const url = String(server["url"] ?? "");
  const vars = isObject(server["variables"]) ? server["variables"] : {};
  return url.replace(/\{([^}]+)\}/g, (whole, key: string) => {
    const v = vars[key];
    return isObject(v) && v["default"] !== undefined
      ? String(v["default"])
      : whole;
  });
}

function pickServerUrl(...levels: unknown[]): string | null {
  for (const servers of levels) {
    if (Array.isArray(servers) && isObject(servers[0])) {
      return fillServerVariables(servers[0]);
    }
  }
  return null;
}

interface Param {
  name: string;
  in: "path" | "query";
  required: boolean;
  schema: unknown;
}

export function parseOpenApi(content: string): ParsedImport {
  const root = parseText(content);
  if (!isObject(root)) {
    throw invalid(
      "the document must be a mapping (an OpenAPI object)",
      "document",
    );
  }
  if ("swagger" in root) {
    throw invalid(
      "Swagger 2.0 is not supported; convert the spec to OpenAPI 3.x first",
      "swagger",
    );
  }
  const version = root["openapi"];
  if (typeof version !== "string" || !/^3\.\d+(\.\d+)?$/.test(version)) {
    throw invalid(
      `expected an "openapi" version 3.x, found ${JSON.stringify(version)}`,
      "openapi",
    );
  }
  const paths = root["paths"];
  const webhooks = isObject(root["webhooks"]) ? root["webhooks"] : {};
  if (paths !== undefined && !isObject(paths)) {
    throw invalid('"paths" must be a mapping', "paths");
  }
  if (!isObject(paths) && Object.keys(webhooks).length === 0) {
    throw invalid("the spec has no paths to import", "paths");
  }

  const refs = new RefResolver(root);
  const definitions: ToolDefinition[] = [];
  const skipped: SkippedItem[] = [];
  const warnings: string[] = [];
  const usedNames = new Set<string>();
  let securedOperations = 0;

  for (const name of Object.keys(webhooks)) {
    skipped.push({
      item: `webhook ${name}`,
      reason:
        "webhooks are sent by the API to you; there is nothing for an agent to call",
    });
  }

  for (const [path, rawItem] of Object.entries(isObject(paths) ? paths : {})) {
    if (path.startsWith("x-")) continue;
    if (!path.startsWith("/")) {
      throw invalid(`path must start with "/"`, `paths.${path}`);
    }
    if (!isObject(rawItem)) {
      throw invalid("a path item must be a mapping", `paths.${path}`);
    }
    if (typeof rawItem["$ref"] === "string") {
      skipped.push({
        item: `path ${path}`,
        reason: `path item is a $ref (${rawItem["$ref"]}); referenced path items are not supported`,
      });
      continue;
    }

    for (const method of METHODS) {
      const operation = rawItem[method];
      if (operation === undefined) continue;
      const label = `${method.toUpperCase()} ${path}`;
      if (!isObject(operation)) {
        throw invalid(
          "an operation must be a mapping",
          `paths.${path}.${method}`,
        );
      }
      try {
        refs.startOperation();
        const built = buildTool(
          refs,
          root,
          rawItem,
          operation,
          method,
          path,
          usedNames,
          warnings,
        );
        if (
          Array.isArray(operation["security"])
            ? operation["security"].length
            : Array.isArray(root["security"])
              ? root["security"].length
              : 0
        ) {
          securedOperations += 1;
        }
        const checked = toolDefinitionSchema.safeParse(built);
        if (!checked.success) {
          const why = checked.error.issues
            .map((i) => `${i.path.join(".")}: ${i.message}`)
            .join("; ");
          throw new SkipOperation(`the generated tool is not valid (${why})`);
        }
        usedNames.add(checked.data.name);
        definitions.push(checked.data);
      } catch (e) {
        if (e instanceof SkipOperation) {
          skipped.push({ item: label, reason: e.message });
        } else if (e instanceof InvalidRef) {
          // The spec points at something that is not there: the document is
          // wrong, so the whole import fails and nothing is saved.
          throw invalid(e.message, `paths.${path}.${method}`);
        } else {
          throw e;
        }
      }
    }

    // OpenAPI 3.2 adds a QUERY method and custom methods. Report them instead of dropping them.
    if (rawItem["query"] !== undefined) {
      skipped.push({
        item: `QUERY ${path}`,
        reason: "the OpenAPI 3.2 QUERY method is not supported yet",
      });
    }
    if (isObject(rawItem["additionalOperations"])) {
      for (const name of Object.keys(rawItem["additionalOperations"])) {
        skipped.push({
          item: `${name.toUpperCase()} ${path}`,
          reason:
            "custom HTTP methods (additionalOperations) are not supported yet",
        });
      }
    }
  }

  warnings.push(...refs.warnings);
  if (securedOperations > 0) {
    warnings.push(
      `${securedOperations} operation(s) declare security requirements; upstream authentication is configured separately and is not imported`,
    );
  }
  return { definitions, skipped, warnings };
}

function buildTool(
  refs: RefResolver,
  root: Json,
  pathItem: Json,
  operation: Json,
  method: Method,
  path: string,
  usedNames: Set<string>,
  warnings: string[],
): ToolDefinition {
  // Name: operationId, else method + path; made unique within this import.
  let name = safeName(
    typeof operation["operationId"] === "string" && operation["operationId"]
      ? operation["operationId"]
      : `${method}_${path}`,
  );
  if (usedNames.has(name)) {
    // Leave room for the suffix so the result stays within 64 characters.
    const withSuffix = (n: number) =>
      `${name.slice(0, MAX_NAME - `_${n}`.length)}_${n}`;
    let n = 2;
    while (usedNames.has(withSuffix(n))) n += 1;
    warnings.push(
      `${method.toUpperCase()} ${path}: name '${name}' was already used; renamed to '${withSuffix(n)}'`,
    );
    name = withSuffix(n);
  }

  const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  let description =
    text(operation["description"]) ||
    text(operation["summary"]) ||
    `${method.toUpperCase()} ${path}`;
  if (description.length > 1024) {
    warnings.push(`${name}: description was cut to 1024 characters`);
    description = description.slice(0, 1024);
  }

  // Path-level parameters apply to every operation, unless the operation redefines them.
  const rawParams = [
    ...(Array.isArray(operation["parameters"]) ? operation["parameters"] : []),
    ...(Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : []),
  ];
  const params: Param[] = [];
  const seen = new Set<string>();
  for (const raw of rawParams) {
    const p = refs.resolve(raw);
    if (!isObject(p) || typeof p["name"] !== "string") {
      throw new SkipOperation("a parameter has no name");
    }
    const where = p["in"];
    const key = `${where}:${p["name"]}`;
    if (seen.has(key)) continue; // the operation's own definition wins
    seen.add(key);
    if (where !== "path" && where !== "query") {
      warnings.push(
        `${name}: ${String(where)} parameter '${p["name"]}' is not exposed as tool input`,
      );
      continue;
    }
    let schema: unknown = p["schema"];
    if (schema === undefined && isObject(p["content"])) {
      schema = Object.values(p["content"])
        .map((m) => (isObject(m) ? m["schema"] : undefined))
        .find((s) => s !== undefined);
    }
    if (schema === undefined) {
      warnings.push(
        `${name}: parameter '${p["name"]}' has no schema; accepted as any value`,
      );
      schema = {};
    }
    schema = normalizeSchema(schema);
    if (
      isObject(schema) &&
      typeof p["description"] === "string" &&
      schema["description"] === undefined
    ) {
      schema = { ...schema, description: p["description"] };
    }
    params.push({
      name: p["name"],
      in: where,
      required: where === "path" || p["required"] === true,
      schema,
    });
  }

  const properties: Json = {};
  const required: string[] = [];
  const seenNames = new Set<string>();
  const keptParams: Param[] = [];
  for (const p of params) {
    if (seenNames.has(p.name)) {
      warnings.push(
        `${name}: ${p.in} parameter '${p.name}' has the same name as another input and was dropped`,
      );
      continue;
    }
    seenNames.add(p.name);
    keptParams.push(p);
    properties[p.name] = p.schema;
    if (p.required) required.push(p.name);
  }

  // Request body: prefer JSON; otherwise take whatever content type is declared.
  let bodyProperty: string | null = null;
  let bodyContentType: string | null = null;
  const body =
    operation["requestBody"] === undefined
      ? undefined
      : refs.resolve(operation["requestBody"]);
  if (isObject(body) && isObject(body["content"])) {
    const types = Object.keys(body["content"]);
    bodyContentType = types.find((t) => /json/i.test(t)) ?? types[0] ?? null;
    const media = bodyContentType
      ? (body["content"] as Json)[bodyContentType]
      : undefined;
    const schema =
      isObject(media) && media["schema"] !== undefined ? media["schema"] : {};
    bodyProperty = seenNames.has("body") ? "request_body" : "body";
    properties[bodyProperty] = normalizeSchema(schema);
    if (body["required"] === true) required.push(bodyProperty);
  }

  return {
    name,
    description,
    inputSchema: {
      type: "object",
      properties,
      ...(required.length > 0 ? { required } : {}),
    },
    executionType: "rest",
    authRef: null,
    source: {
      kind: "openapi",
      method,
      path,
      serverUrl: pickServerUrl(
        operation["servers"],
        pathItem["servers"],
        root["servers"],
      ),
      parameters: keptParams.map((p) => ({ name: p.name, in: p.in })),
      bodyProperty,
      bodyContentType,
    },
  };
}
