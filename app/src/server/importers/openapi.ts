import { createHash } from "node:crypto";
import { isMap, isPair, isScalar, isSeq, parseDocument, type Node } from "yaml";
import {
  findUnstorable,
  UNSTORABLE_MESSAGE,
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
/** Node visits allowed across a whole import, so many operations that each expand a big schema cannot add up to minutes. */
const MAX_TOTAL_EXPANDED_NODES = 5_000_000;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function invalid(message: string, path: string): AppError {
  return new AppError(400, "invalid_source", `${path}: ${message}`, [
    { path, message },
  ]);
}

/** Thrown inside one operation to skip just that operation. */
class SkipOperation extends Error {}

interface Scan {
  /** Something that makes the whole document unusable, with where it is. */
  fatal: { path: string; message: string } | null;
  warnings: string[];
}

/**
 * Walks the parsed document once for things that would otherwise fail later,
 * in the database or in JavaScript itself, with no hint of where:
 * characters that cannot be stored, the key `__proto__` (which JavaScript
 * treats specially), and numbers outside what a JSON number can hold.
 */
function scanDocument(root: unknown): Scan {
  const warnings: string[] = [];
  let fatal: Scan["fatal"] = null;
  const fail = (path: string, message: string) => {
    fatal ??= { path: path || "document", message };
  };

  // Objects on the path from the root to here. YAML aliases can make a
  // document contain itself, which would otherwise walk forever.
  const ancestors = new Set<object>();

  const walk = (node: unknown, at: string) => {
    if (fatal) return;
    checkDeadline();
    if (
      node instanceof Date ||
      node instanceof Map ||
      node instanceof Set ||
      node instanceof Uint8Array
    ) {
      fail(
        at,
        "uses a YAML date, set, map or binary value, which cannot be imported; write it as a plain string",
      );
      return;
    }
    if (typeof node === "object" && node !== null) {
      if (ancestors.has(node)) {
        fail(
          at,
          "refers back to itself (a circular YAML alias), which cannot be imported",
        );
        return;
      }
      ancestors.add(node);
      try {
        walkContainer(node, at);
      } finally {
        ancestors.delete(node);
      }
      return;
    }
    if (typeof node === "string") {
      if (findUnstorable(node) !== null) fail(at, UNSTORABLE_MESSAGE);
    } else if (typeof node === "number") {
      if (!Number.isFinite(node)) {
        fail(
          at,
          "has a number that is infinite or not a number, which JSON cannot hold",
        );
      } else if (
        Number.isInteger(node) &&
        !Number.isSafeInteger(node) &&
        warnings.length < 5
      ) {
        warnings.push(
          `${at}: the integer ${node} is larger than 2^53, so it is stored approximately`,
        );
      }
    }
  };

  const walkContainer = (node: object, at: string) => {
    if (Array.isArray(node)) {
      node.forEach((n, i) => walk(n, `${at}[${i}]`));
      return;
    }
    for (const [key, value] of Object.entries(node)) {
      const here = at ? `${at}.${key}` : key;
      if (key === "__proto__") {
        fail(here, "uses the reserved key __proto__, which cannot be imported");
      } else if (findUnstorable(key) !== null) {
        fail(here, UNSTORABLE_MESSAGE);
      }
      walk(value, here);
    }
  };
  walk(root, "");
  return { fatal, warnings };
}

/**
 * Limit on the CPU time spent processing one spec. It is CPU time and not the
 * clock on the wall on purpose: a busy machine stretches the wall clock a
 * lot, and CPU time much less. It is not immune: on a machine with every core
 * busy the same parse uses more CPU time too, so a spec near the limit can be
 * refused by accident; a refusal is charged to its sender like a timeout
 * (see `openapi-isolated.ts` for why). The check is cooperative: loops call
 * `checkDeadline`.
 */
const IMPORT_DEADLINE_MS = 5000;
let deadline = Number.POSITIVE_INFINITY;
let deadlineTicks = 0;

/** CPU time this process has used so far, in milliseconds. */
function cpuMs(): number {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1000;
}

function checkDeadline() {
  deadlineTicks += 1;
  if (deadlineTicks % 64 !== 0) return;
  if (cpuMs() > deadline) {
    throw invalid(
      "the spec took too long to process; it is too large or too complex",
      "document",
    );
  }
}

/** Gives `!!float 100`, `!!int 5` and `!!str 5` the plain value PyYAML gives them. */
function applyStandardTags(root: Node | null) {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (isScalar(node)) {
      const tag = node.tag;
      if (
        tag === "tag:yaml.org,2002:float" ||
        tag === "tag:yaml.org,2002:int"
      ) {
        const number = Number(String(node.source ?? node.value));
        if (Number.isFinite(number)) {
          node.value = number;
          node.tag = undefined;
        }
      } else if (tag === "tag:yaml.org,2002:str") {
        node.value = String(node.source ?? node.value);
        node.tag = undefined;
      }
    } else if (isMap(node)) {
      for (const item of node.items) stack.push(item.key, item.value);
    } else if (isSeq(node)) {
      for (const item of node.items) stack.push(item);
    }
  }
}

/** Offset in the text of the first repeated key of any mapping, or null. Linear in the size of the document. */
function duplicateKey(root: Node | null): number | null {
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const node = stack.pop();
    if (isMap(node)) {
      const seen = new Set<string>();
      for (const item of node.items) {
        if (!isPair(item)) continue;
        const key = item.key;
        if (isScalar(key)) {
          const id = key.value === null ? "" : String(key.value);
          if (seen.has(id)) return key.range?.[0] ?? 0;
          seen.add(id);
        }
        stack.push(item.key, item.value);
      }
    } else if (isSeq(node)) {
      for (const item of node.items) stack.push(item);
    }
  }
  return null;
}

function positionAt(text: string, offset: number) {
  let line = 1;
  let last = -1;
  for (let i = text.indexOf("\n"); i !== -1 && i < offset;) {
    line += 1;
    last = i;
    i = text.indexOf("\n", i + 1);
  }
  return { line, col: offset - last };
}

/** Reads JSON or YAML (JSON is valid YAML) and says where it breaks. */
function parseText(content: string): { value: unknown; warnings: string[] } {
  // The parser's own duplicate-key check is quadratic in the keys of one
  // mapping (a 2 MB spec took minutes), so it is replaced by `duplicateKey`.
  const doc = parseDocument(content, {
    prettyErrors: true,
    merge: true,
    uniqueKeys: false,
  });
  applyStandardTags(doc.contents as Node | null);
  // `!!float 100` and friends are plain JSON once read; every other warning
  // (unsupported tags such as !!omap) refuses the spec.
  const warning = doc.warnings.find(
    (w) =>
      !/Unresolved tag: tag:yaml\.org,2002:(float|int|str)\b/.test(w.message),
  );
  const err = doc.errors[0] ?? warning;
  if (!err) {
    const dup = duplicateKey(doc.contents as Node | null);
    if (dup !== null) {
      const { line, col } = positionAt(content, dup);
      throw invalid("Map keys must be unique", `line ${line}, column ${col}`);
    }
  }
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
  const scan = scanDocument(value);
  if (scan.fatal) throw invalid(scan.fatal.message, scan.fatal.path);
  return { value, warnings: scan.warnings };
}

/** The spec is wrong in a way that makes one operation, and so the import, invalid. */
class InvalidSpec extends Error {}

/** Reads an own property only, so `constructor` or `__proto__` never "exist" by inheritance. */
function ownGet(node: unknown, key: string): unknown {
  if (Array.isArray(node)) {
    return /^(0|[1-9]\d*)$/.test(key) && Object.hasOwn(node, key)
      ? node[Number(key)]
      : undefined;
  }
  return isObject(node) && Object.hasOwn(node, key) ? node[key] : undefined;
}

function pointerGet(root: Json, ref: string): unknown {
  let node: unknown = root;
  for (const raw of ref.slice(2).split("/")) {
    let key: string;
    try {
      key = decodeURIComponent(raw);
    } catch {
      throw new InvalidSpec(`$ref is not a valid JSON pointer: ${short(ref)}`);
    }
    key = key.replace(/~1/g, "/").replace(/~0/g, "~");
    node = ownGet(node, key);
    if (node === undefined) return undefined;
  }
  return node;
}

/** A $ref to another file or URL: valid, but not something this importer follows. */
const EXTERNAL_REF =
  /^(\.{0,2}\/|[a-z][a-z0-9+.-]*:|[^#\s]+\.(ya?ml|json)(#.*)?$)/i;

const MAX_RESOLVE_DEPTH = 300;
/** Characters of text one operation may expand to, and the whole import. */
const MAX_OPERATION_CHARS = 2_000_000;
const MAX_TOTAL_CHARS = 64_000_000;

/** Keywords that describe a schema without constraining values. */
const ANNOTATIONS = new Set([
  "description",
  "summary",
  "title",
  "example",
  "examples",
  "deprecated",
  "readOnly",
  "writeOnly",
  "default",
  "$comment",
]);

/** Notes about patterns that could not be made strict, collected into the report. */
let patternNotes: string[] = [];

/** `nullable` means something only in OpenAPI 3.0; later versions ignore it. */
let nullableIsKeyword = true;

const sizeCache = new WeakMap<object, number>();

/**
 * Rough size, in characters, of a JSON-like value. Walks with its own stack,
 * and remembers the answer per object, so a big literal that many `$ref`s
 * point at is measured once.
 */
function sizeOf(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 4;
  const cached = sizeCache.get(value);
  if (cached !== undefined) return cached;
  let total = 0;
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    if (typeof node === "string") total += node.length;
    else if (typeof node === "object" && node !== null) {
      total += 2;
      if (Array.isArray(node)) {
        for (const item of node) stack.push(item);
      } else {
        for (const [k, v] of Object.entries(node)) {
          total += k.length;
          stack.push(v);
        }
      }
    } else total += 4;
  }
  sizeCache.set(value, total);
  return total;
}

/** The most one imported tool definition may hold, and tools per import. */
const MAX_TOOL_CHARS = 1024 * 1024;
const MAX_TOOLS_PER_IMPORT = 5000;

/** Cuts a long piece of user text so a message built from it stays small. */
function short(text: string, max = 120): string {
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

const MAX_SKIPPED = 5000;
/** Skipped entries thrown away while parsing to keep memory bounded. */
let droppedSkipped = 0;
const MAX_WARNINGS = 1000;

/** Keeps a report list to `max` entries, ending with a count of the rest. */
function capReport<T>(
  list: T[],
  max: number,
  more: (n: number) => T,
  alreadyDropped = 0,
): T[] {
  const extra = Math.max(0, list.length - max) + alreadyDropped;
  return extra === 0 ? list : [...list.slice(0, max), more(extra)];
}

/** Keeps a path label short, so building it never costs more than a few bytes. */
function joinAt(at: string, key: string): string {
  const next = at ? `${at}.${key.slice(0, 60)}` : key.slice(0, 60);
  return next.length > 300 ? next.slice(-300) : next;
}

/** Replaces internal $refs with what they point at, cutting recursion. */
class RefResolver {
  private budget = MAX_EXPANDED_NODES;
  private totalBudget = MAX_TOTAL_EXPANDED_NODES;
  private depth = 0;
  private operationChars = MAX_OPERATION_CHARS;
  private totalChars = MAX_TOTAL_CHARS;
  /** Each distinct $ref text is looked up once, and named by a small number. */
  private readonly targets = new Map<string, unknown>();
  private readonly ids = new Map<string, string>();
  /** From 3.1 on, keywords next to a $ref apply together with the target. */
  private readonly strict: boolean;
  readonly warnings: string[] = [];

  constructor(private readonly root: Json) {
    const version = root["openapi"];
    this.strict = typeof version === "string" && !version.startsWith("3.0");
  }

  /**
   * Resolves a parameter or request body, which may be a Reference Object
   * with a `summary` or `description` next to its `$ref`. Those siblings just
   * replace the target's; the schema inside is still resolved as a schema.
   */
  resolveReferenceObject(raw: unknown): unknown {
    if (!isObject(raw) || typeof raw["$ref"] !== "string") {
      return this.resolve(raw);
    }
    const { $ref, ...rest } = raw;
    const target = this.resolve({ $ref });
    return isObject(target)
      ? { ...target, ...(this.resolve(rest) as Json) }
      : target;
  }

  startOperation() {
    this.budget = MAX_EXPANDED_NODES;
    this.operationChars = MAX_OPERATION_CHARS;
  }

  private charge(length: number) {
    this.operationChars -= length;
    this.totalChars -= length;
    if (this.totalChars < 0) {
      throw new InvalidSpec(
        "the spec is too large to expand: its $refs add up to too much text",
      );
    }
    if (this.operationChars < 0) {
      throw new SkipOperation(
        "schema is too large once its $refs are expanded (text limit reached)",
      );
    }
  }

  private idOf(ref: string): string {
    let id = this.ids.get(ref);
    if (id === undefined) {
      id = String(this.ids.size);
      this.ids.set(ref, id);
    }
    return id;
  }

  private merge(resolved: Json, siblings: Json): Json {
    if (!this.strict) return mergeSiblings(resolved, siblings);
    const annotations: Json = {};
    const rest: Json = {};
    for (const [k, v] of Object.entries(siblings)) {
      // `unevaluated*` only sees what was checked beside it, so it has to
      // stay next to the `allOf` instead of moving into a branch of it.
      const beside =
        ANNOTATIONS.has(k) || (k.startsWith("unevaluated") && !(k in resolved));
      (beside ? annotations : rest)[k] = v;
    }
    if (Object.keys(rest).length === 0) return { ...resolved, ...annotations };
    return { ...annotations, allOf: [resolved, rest] };
  }

  resolve(
    node: unknown,
    stack: string[] = [],
    at = "",
    asMap = false,
  ): unknown {
    // Deep nesting or a long chain of $refs would overflow the call stack.
    if (this.depth >= MAX_RESOLVE_DEPTH) {
      throw new SkipOperation(
        "schema is nested too deeply once its $refs are followed",
      );
    }
    this.depth += 1;
    try {
      return this.resolveNode(node, stack, at, asMap);
    } finally {
      this.depth -= 1;
    }
  }

  private resolveNode(
    node: unknown,
    stack: string[],
    at: string,
    asMap: boolean,
  ): unknown {
    checkDeadline();
    if (typeof node === "string") this.charge(node.length);
    if (--this.totalBudget < 0) {
      throw new InvalidSpec(
        "the spec is too large to expand: its $refs add up to too many schema nodes",
      );
    }
    if (--this.budget < 0) {
      throw new SkipOperation(
        "schema is too large once its $refs are expanded (limit reached)",
      );
    }
    if (Array.isArray(node)) {
      return node.map((n, i) => this.resolve(n, stack, `${at}[${i}]`));
    }
    if (!isObject(node)) return node;

    const ref = asMap ? undefined : node["$ref"];
    if (typeof ref === "string") {
      if (!ref.startsWith("#")) {
        if (EXTERNAL_REF.test(ref)) {
          throw new SkipOperation(
            `external $ref is not supported: ${short(ref)}`,
          );
        }
        throw new InvalidSpec(
          `$ref is not a valid JSON pointer: ${short(ref)}`,
        );
      }
      if (/^#[^/]/.test(ref)) {
        throw new SkipOperation(
          `$ref to a named anchor is not supported: ${short(ref)}`,
        );
      }
      if (!ref.startsWith("#/")) {
        throw new InvalidSpec(
          `$ref is not a valid JSON pointer: ${short(ref)}`,
        );
      }
      const refId = this.idOf(ref);
      if (stack.includes(refId)) {
        this.warnings.push(
          `recursive schema ${short(ref)} was cut at ${at || "root"} (replaced by an open schema)`,
        );
        return {};
      }
      let target = this.targets.get(ref);
      if (target === undefined) {
        target = pointerGet(this.root, ref);
        if (target !== undefined) this.targets.set(ref, target);
      }
      if (target === undefined) {
        throw new InvalidSpec(`$ref points at nothing: ${short(ref)}`);
      }
      const siblings = Object.fromEntries(
        Object.entries(node).filter(([key]) => key !== "$ref"),
      );
      const resolved = this.resolve(target, [...stack, refId], at);
      if (Object.keys(siblings).length === 0) return resolved;
      if (isObject(resolved)) {
        return this.merge(resolved, this.resolve(siblings, stack, at) as Json);
      }
      // A boolean target: `true` accepts anything, so the siblings are the
      // whole schema; `false` accepts nothing, whatever the siblings say.
      return resolved === true
        ? (this.resolve(siblings, stack, at) as Json)
        : resolved;
    }

    const out: Json = {};
    for (const [k, v] of Object.entries(node)) {
      const here = joinAt(at, k);
      this.charge(k.length);
      if (!asMap && (DATA_KEYWORDS.has(k) || k.startsWith("x-"))) {
        this.charge(sizeOf(v));
        out[k] = v;
      } else if (!asMap && SCHEMA_MAPS.has(k)) {
        out[k] = this.resolve(v, stack, here, true);
      } else out[k] = this.resolve(v, stack, here);
    }
    return out;
  }
}

/**
 * Combines a resolved $ref target with the keywords written next to the
 * $ref. Sibling keywords win, except that `required` lists are joined and
 * `properties` are merged, so neither side silently loses its constraints.
 */
function mergeSiblings(target: Json, siblings: Json): Json {
  const out: Json = { ...target, ...siblings };
  if (
    Array.isArray(target["required"]) &&
    Array.isArray(siblings["required"])
  ) {
    out["required"] = [
      ...new Set([...target["required"], ...siblings["required"]]),
    ];
  }
  if (isObject(target["properties"]) && isObject(siblings["properties"])) {
    out["properties"] = { ...target["properties"], ...siblings["properties"] };
  }
  return out;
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
    else if (!asMap && k === "pattern" && typeof v === "string") {
      out[k] = fixPattern(v);
    } else if (!asMap && k === "patternProperties" && isObject(v)) {
      out[k] = Object.fromEntries(
        Object.entries(normalizeSchema(v, true) as Json).map(([key, value]) => [
          fixPattern(key),
          value,
        ]),
      );
    } else if (!asMap && SCHEMA_MAPS.has(k)) out[k] = normalizeSchema(v, true);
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
  const nullable = out["nullable"] === true && nullableIsKeyword;
  delete out["nullable"];
  if (!nullable) return out;
  if (typeof out["type"] === "string") {
    out["type"] = [out["type"], "null"];
    return out;
  }
  if (Array.isArray(out["type"])) {
    if (!out["type"].includes("null")) out["type"] = [...out["type"], "null"];
    return out;
  }
  // No single type to extend (allOf, oneOf, enum, ...): accept null as an
  // alternative to the whole schema.
  return { anyOf: [out, { type: "null" }] };
}

/** A pattern valid only without the `u` flag (for example `\:`) is rewritten so it is valid with it. */
function fixPattern(pattern: string): string {
  const valid = (p: string) => {
    try {
      new RegExp(p, "u");
      return true;
    } catch {
      return false;
    }
  };
  if (valid(pattern)) return pattern;
  const candidate = pattern
    .replace(/\\([^\w\s^$\\.*+?()[\]{}|/-])/g, "$1")
    .replace(/\\([_ ])/g, "$1");
  if (valid(candidate)) return candidate;
  if (patternNotes.length < 20) {
    patternNotes.push(
      `a pattern (${short(pattern, 60)}) is valid only in lenient regular-expression readers and may not work with strict JSON Schema tools`,
    );
  }
  return pattern;
}

const MAX_NAME = 64;

/**
 * Makes a valid tool name. A name over 64 characters keeps its first 55 and
 * ends with a short hash of the whole name, so two long names that share a
 * prefix stay different, and the same spec always yields the same names.
 */
const suffixCounters = new WeakMap<Set<string>, Map<string, number>>();

function trimUnderscores(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "_") start += 1;
  while (end > start && text[end - 1] === "_") end -= 1;
  return text.slice(start, end);
}

function safeName(raw: string): string {
  let name = trimUnderscores(raw.replace(/[^a-zA-Z0-9_-]+/g, "_"));
  if (!/^[a-zA-Z]/.test(name)) name = `op_${name}`;
  if (name.length <= MAX_NAME) return name;
  const hash = createHash("sha1").update(name).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_NAME - 9)}_${hash}`;
}

const MAX_SERVER_URL = 2048;
const MAX_PATH_LENGTH = 4096;
const serverUrls = new WeakMap<object, string | null>();

/** The server URL with its variables filled in, worked out once per server object; null if it is unreasonably long. */
function fillServerVariables(server: Json): string | null {
  const cached = serverUrls.get(server);
  if (cached !== undefined) return cached;
  const url = String(server["url"] ?? "");
  const vars = isObject(server["variables"]) ? server["variables"] : {};
  let result: string | null = null;
  if (url.length <= MAX_SERVER_URL) {
    const filled = url.replace(/\{([^{}]+)\}/g, (whole, key: string) => {
      const v = vars[key];
      const value =
        isObject(v) && v["default"] !== undefined ? String(v["default"]) : null;
      return value !== null && value.length <= MAX_SERVER_URL ? value : whole;
    });
    result = filled.length <= MAX_SERVER_URL ? filled : null;
  }
  serverUrls.set(server, result);
  return result;
}

/** Warnings raised while picking server URLs, collected into the report. */
let serverWarnings: string[] = [];
const warnedServers = new WeakSet<object>();

function pickServerUrl(...levels: unknown[]): string | null {
  for (const servers of levels) {
    if (Array.isArray(servers) && isObject(servers[0])) {
      const url = fillServerVariables(servers[0]);
      if (
        url !== null &&
        /\{[^{}]+\}/.test(url) &&
        !warnedServers.has(servers[0])
      ) {
        warnedServers.add(servers[0]);
        serverWarnings.push(
          "a server URL has variables without a usable default; they were left as written",
        );
      }
      if (url === null && !warnedServers.has(servers[0])) {
        warnedServers.add(servers[0]);
        serverWarnings.push(
          `a server URL longer than ${MAX_SERVER_URL} characters (after filling in its variables) was not kept; those tools have no base URL`,
        );
      }
      return url;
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

/** Fields a path item may have besides its operations; anything else is reported, not dropped. */
const PATH_ITEM_FIELDS = new Set([
  "summary",
  "description",
  "servers",
  "parameters",
  "$ref",
  "query",
  "additionalOperations",
  ...METHODS,
]);

export function parseOpenApi(content: string): ParsedImport {
  deadline = cpuMs() + IMPORT_DEADLINE_MS;
  try {
    return parseOpenApiWithin(content);
  } finally {
    deadline = Number.POSITIVE_INFINITY;
  }
}

function parseOpenApiWithin(content: string): ParsedImport {
  const { value: root, warnings: scanWarnings } = parseText(content);
  serverWarnings = [];
  patternNotes = [];
  droppedSkipped = 0;
  nullableIsKeyword =
    isObject(root) &&
    typeof root["openapi"] === "string" &&
    root["openapi"].startsWith("3.0");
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
  if (root["webhooks"] !== undefined && !isObject(root["webhooks"])) {
    throw invalid('"webhooks" must be a mapping', "webhooks");
  }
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
  const warnings: string[] = [...scanWarnings];
  const usedNames = new Set<string>();
  let securedOperations = 0;

  if (isObject(paths) && Object.keys(paths).length === 0) {
    warnings.push("paths is empty, so there are no operations to import");
  }

  for (const name of Object.keys(webhooks)) {
    skipped.push({
      item: `webhook ${name}`,
      reason:
        "webhooks are sent by the API to you; there is nothing for an agent to call",
    });
  }

  for (const [path, rawItem] of Object.entries(isObject(paths) ? paths : {})) {
    checkDeadline();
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
    if (
      rawItem["parameters"] !== undefined &&
      !Array.isArray(rawItem["parameters"])
    ) {
      throw invalid("parameters must be a list", `paths.${path}.parameters`);
    }

    const reportedBefore = definitions.length + skipped.length + droppedSkipped;
    for (const method of METHODS) {
      const operation = rawItem[method];
      if (operation === undefined) continue;
      checkDeadline();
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
        if (sizeOf(built) > MAX_TOOL_CHARS) {
          throw new SkipOperation(
            "the generated tool is larger than 1 MB once its $refs are expanded",
          );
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
        if (definitions.length > MAX_TOOLS_PER_IMPORT) {
          throw invalid(
            `the spec has more than ${MAX_TOOLS_PER_IMPORT} operations; import it in parts`,
            "paths",
          );
        }
      } catch (e) {
        if (e instanceof SkipOperation) {
          skipped.push({ item: label, reason: e.message });
        } else if (e instanceof InvalidSpec) {
          // The spec points at something that is not there: the document is
          // wrong, so the whole import fails and nothing is saved.
          throw invalid(e.message, `paths.${path}.${method}`);
        } else {
          throw e;
        }
      }

      // Callbacks are requests the API sends to the caller, like webhooks.
      if (isObject(operation["callbacks"])) {
        // One entry per operation: a callbacks block shared (by a YAML alias)
        // across hundreds of operations must not multiply into a huge report.
        const names: string[] = [];
        let count = 0;
        for (const callback in operation["callbacks"]) {
          count += 1;
          if (names.length < 5) names.push(callback);
        }
        if (count > 0) {
          skipped.push({
            item: `callbacks of ${label}`,
            reason: `${count} callback(s) (${names.join(", ")}${count > names.length ? ", ..." : ""}) are sent by the API to you; there is nothing for an agent to call`,
          });
        }
      }
    }

    // Anything else in a path item is reported, never silently dropped. The
    // usual mistake is an upper-case method such as GET, which OpenAPI does not recognise.
    {
      const unknown: string[] = [];
      let unknownCount = 0;
      for (const key in rawItem) {
        if (PATH_ITEM_FIELDS.has(key) || key.startsWith("x-")) continue;
        unknownCount += 1;
        if (unknown.length < 6) unknown.push(key);
        if (unknownCount % 1000 === 0) checkDeadline();
      }
      if (unknownCount <= 5) {
        for (const key of unknown) {
          skipped.push({
            item: `${key} ${path}`,
            reason: (METHODS as readonly string[]).includes(key.toLowerCase())
              ? `HTTP methods in OpenAPI are lower case; '${key}' was ignored`
              : `'${key}' is not a recognised path item field, so it was ignored`,
          });
        }
      } else {
        // One entry for the path item: a block of fields shared by a YAML
        // alias must not add one entry per field per path.
        skipped.push({
          item: `fields of ${path}`,
          reason: `${unknownCount} fields are not recognised path item fields (${unknown.slice(0, 5).join(", ")}, ...), so they were ignored`,
        });
      }
    }

    // OpenAPI 3.2 adds a QUERY method and custom methods. Report them instead of dropping them.
    if (rawItem["query"] !== undefined) {
      skipped.push({
        item: `QUERY ${path}`,
        reason: "the OpenAPI 3.2 QUERY method is not supported yet",
      });
    }
    if (rawItem["additionalOperations"] !== undefined) {
      if (!isObject(rawItem["additionalOperations"])) {
        throw invalid(
          "additionalOperations must be a mapping",
          `paths.${path}.additionalOperations`,
        );
      }
      const custom: string[] = [];
      let customCount = 0;
      for (const name in rawItem["additionalOperations"]) {
        customCount += 1;
        if (custom.length < 6) custom.push(name);
        if (customCount % 1000 === 0) checkDeadline();
      }
      if (customCount <= 5) {
        for (const name of custom) {
          skipped.push({
            item: `${name.toUpperCase()} ${path}`,
            reason:
              "custom HTTP methods (additionalOperations) are not supported yet",
          });
        }
      } else {
        skipped.push({
          item: `additionalOperations of ${path}`,
          reason: `${customCount} custom HTTP methods (${custom.slice(0, 5).join(", ")}, ...) are not supported yet`,
        });
      }
    }
    if (skipped.length > MAX_SKIPPED * 2) {
      droppedSkipped += skipped.length - MAX_SKIPPED;
      skipped.length = MAX_SKIPPED;
    }
    checkDeadline();
    if (
      definitions.length + skipped.length + droppedSkipped ===
      reportedBefore
    ) {
      skipped.push({
        item: `path ${path}`,
        reason: "the path item has no operations, so nothing was imported",
      });
    }
  }

  warnings.push(...refs.warnings);
  // Warnings about the whole spec come first, so the cap never hides them.
  const head: string[] = [];
  if (securedOperations > 0) {
    head.push(
      `${securedOperations} operation(s) declare security requirements; upstream authentication is configured separately and is not imported`,
    );
  }
  head.push(...serverWarnings, ...patternNotes);
  warnings.unshift(...head);
  return {
    definitions,
    skipped: capReport(
      skipped.map((s) => ({
        item: short(s.item, 300),
        reason: short(s.reason, 300),
      })),
      MAX_SKIPPED,
      (n) => ({ item: "more", reason: `and ${n} more skipped items` }),
      droppedSkipped,
    ),
    warnings: capReport(
      warnings.map((w) => short(w, 300)),
      MAX_WARNINGS,
      (n) => `and ${n} more warnings`,
    ),
  };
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
  if (path.length > MAX_PATH_LENGTH) {
    throw new SkipOperation(
      `the path is longer than ${MAX_PATH_LENGTH} characters`,
    );
  }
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
    // Remember where the last search for this name ended, so thousands of
    // operations sharing one name do not each start counting from 2 again.
    let counters = suffixCounters.get(usedNames);
    if (!counters) {
      counters = new Map();
      suffixCounters.set(usedNames, counters);
    }
    let n = counters.get(name) ?? 2;
    while (usedNames.has(withSuffix(n))) {
      n += 1;
      checkDeadline();
    }
    counters.set(name, n + 1);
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
    // Never cut between the two halves of a character such as an emoji.
    const high = description.charCodeAt(1023);
    description = description.slice(
      0,
      high >= 0xd800 && high <= 0xdbff ? 1023 : 1024,
    );
  }

  // Path-level parameters apply to every operation, unless the operation redefines them.
  if (
    operation["parameters"] !== undefined &&
    !Array.isArray(operation["parameters"])
  ) {
    throw new InvalidSpec("parameters must be a list");
  }
  const rawParams = [
    ...(Array.isArray(operation["parameters"]) ? operation["parameters"] : []),
    ...(Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : []),
  ];
  const params: Param[] = [];
  const seen = new Set<string>();
  const unexposed: string[] = [];
  for (const raw of rawParams) {
    const p = refs.resolveReferenceObject(raw);
    if (!isObject(p) || typeof p["name"] !== "string") {
      throw new SkipOperation("a parameter has no name");
    }
    if (p["name"] === "__proto__") {
      throw new InvalidSpec(
        "a parameter is named __proto__, which is reserved and cannot be imported",
      );
    }
    const where = p["in"];
    const key = `${where}:${p["name"]}`;
    if (seen.has(key)) continue; // the operation's own definition wins
    seen.add(key);
    if (where !== "path" && where !== "query") {
      unexposed.push(
        `${p["required"] === true ? "required " : ""}${String(where)} parameter '${p["name"]}'`,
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

  // One warning per operation, however many parameters it leaves out.
  if (unexposed.length === 1) {
    warnings.push(
      `${name}: ${unexposed[0]} is not exposed as tool input (only path and query parameters are supported yet), so the API may refuse calls that need it`,
    );
  } else if (unexposed.length > 1) {
    warnings.push(
      `${name}: ${unexposed.length} parameters are not exposed as tool input (only path and query parameters are supported yet), so the API may refuse calls that need them: ${unexposed.slice(0, 3).join(", ")}${unexposed.length > 3 ? ", ..." : ""}`,
    );
  }

  const properties: Json = {};
  const required: string[] = [];
  const seenNames = new Set<string>();
  const keptParams: Param[] = [];
  for (const p of params) {
    checkDeadline();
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

  // A {placeholder} in the path needs a value. If the spec forgot to declare
  // the parameter, add it as a required string so the tool can still be called.
  const placeholders = [...path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]!);
  if (placeholders.length > 1000) {
    throw new SkipOperation(
      `the path has ${placeholders.length} {variables}; at most 1000 are supported`,
    );
  }
  const pathNames = new Set(
    keptParams.filter((p) => p.in === "path").map((p) => p.name),
  );
  for (const placeholder of placeholders) {
    checkDeadline();
    if (placeholder === "__proto__") {
      throw new InvalidSpec(
        "the path has a variable named __proto__, which is reserved",
      );
    }
    if (pathNames.has(placeholder)) continue;
    if (seenNames.has(placeholder)) {
      throw new SkipOperation(
        `the path variable {${placeholder}} clashes with another input of the same name`,
      );
    }
    seenNames.add(placeholder);
    pathNames.add(placeholder);
    keptParams.push({
      name: placeholder,
      in: "path",
      required: true,
      schema: { type: "string" },
    });
    properties[placeholder] = { type: "string" };
    required.push(placeholder);
    warnings.push(
      `${name}: the path variable {${placeholder}} had no parameter definition; it was added as a required string`,
    );
  }

  // Request body: prefer JSON; otherwise take whatever content type is declared.
  let bodyProperty: string | null = null;
  let bodyContentType: string | null = null;
  const body =
    operation["requestBody"] === undefined
      ? undefined
      : refs.resolveReferenceObject(operation["requestBody"]);
  if (operation["requestBody"] !== undefined) {
    // OpenAPI requires a requestBody to say what it contains.
    if (
      !isObject(body) ||
      !isObject(body["content"]) ||
      Object.keys(body["content"]).length === 0
    ) {
      throw new InvalidSpec(
        "requestBody must have a non-empty 'content' mapping",
      );
    }
  }
  if (isObject(body) && isObject(body["content"])) {
    const types = Object.keys(body["content"]);
    bodyContentType = types.find((t) => /json/i.test(t)) ?? types[0] ?? null;
    const media = bodyContentType
      ? (body["content"] as Json)[bodyContentType]
      : undefined;
    const schema =
      isObject(media) && media["schema"] !== undefined ? media["schema"] : {};
    bodyProperty = "body";
    for (let n = 1; seenNames.has(bodyProperty); n += 1) {
      bodyProperty = n === 1 ? "request_body" : `request_body_${n}`;
    }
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
