import Ajv2020, { type ValidateFunction } from "ajv/dist/2020.js";
import { AppError } from "../errors";
import { PoolBusyError, ProcessPool } from "../isolation/process-pool";
// The child process loads re2 by name from a string, which the build cannot
// see. Importing it here makes the production build copy it into its output.
import RE2 from "re2";

/**
 * Checking arguments against a tool's input schema runs code whose cost is
 * set by the caller: a schema can be small and still take exponential time
 * (references that fan out), multiply a few caps together (many patterns
 * times many keys), copy a long name into generated code, or run a process
 * out of memory. So anything that is not small and plain runs in a separate
 * operating-system process, with a hard time limit and a memory limit. A
 * check that overruns, or a process that dies, fails only that call. (A
 * worker thread was tried and is not enough: on Node 24 an out-of-memory
 * thread can abort the whole process.)
 *
 * Fairness: a small pool serves waiting checks round-robin across callers,
 * and one caller may have only a few checks waiting or running.
 *
 * The child process is plain JavaScript in a string. It loads Ajv and RE2 (a
 * regular-expression engine that cannot backtrack catastrophically) from
 * node_modules. It sends back at most a few short error messages, so a schema
 * that fails in a million places cannot flood the main thread with its
 * answer, and it recycles its Ajv instance so nothing accumulates.
 */
const CHILD_SOURCE = `
// A child whose parent has gone away (even by SIGKILL) ends too.
process.on("disconnect", () => process.exit(0));
// The source runs from a file in a temporary folder, so packages are looked
// up from the app's folder instead.
const req = require("node:module").createRequire(process.cwd() + "/");
const Ajv2020 = req("ajv/dist/2020.js");
const RE2 = req("re2");
const Ctor = Ajv2020.default || Ajv2020;
const makeAjv = () =>
  new Ctor({
    strict: false,
    allErrors: true,
    validateFormats: false,
    code: {
      regExp: Object.assign((pattern, flags) => new RE2(pattern, flags), {
        code: 'new (require("re2"))',
      }),
    },
  });
let ajv = makeAjv();
let compiles = 0;
const cut = (text) => (typeof text === "string" ? text.slice(0, 200) : text);
process.on("message", ({ id, request }) => {
  const { schema, args, maxErrors } = request;
  let response;
  // Ajv keeps every compiled schema; start fresh now and then.
  if (++compiles % 200 === 0) ajv = makeAjv();
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    ajv = makeAjv();
    process.send({ id, response: { kind: "bad_schema", message: cut(String((e && e.message) || e)) }, retire: false });
    return;
  }
  try {
    const valid = validate(args);
    const all = validate.errors || [];
    const errors = all.slice(0, maxErrors).map((e) => ({
      instancePath: cut(e.instancePath),
      message: cut(e.message),
      missingProperty: cut(e.params && e.params.missingProperty),
    }));
    response = { kind: "done", valid, errors, total: all.length };
  } catch (e) {
    response = {
      kind: e instanceof RangeError ? "too_deep" : "failed",
      message: cut(String((e && e.message) || e)),
    };
  }
  // Native memory (RE2's compiled patterns) is outside the heap limit: retire
  // the child when its resident memory is large, so it never accumulates.
  const cpu = process.cpuUsage();
  process.send({
    id,
    response,
    // Large memory, or CPU time well before the kernel's 300-second limit.
    retire: process.memoryUsage().rss > 300 * 1024 * 1024 || (cpu.user + cpu.system) / 1e6 > 120,
  });
});
`;

export interface ValidationIssue {
  instancePath: string;
  message?: string;
  missingProperty?: string;
}

export type ValidationOutcome =
  | { kind: "done"; valid: boolean; errors: ValidationIssue[]; total: number }
  | { kind: "bad_schema" | "too_deep" | "failed"; message: string };

/** How long one check may run before it is stopped. */
export const VALIDATION_TIMEOUT_MS = 2000;
/** Errors returned per check; the rest are only counted. */
const MAX_ERRORS = 20;

const pool = new ProcessPool<
  {
    schema: Record<string, unknown>;
    args: Record<string, unknown>;
    maxErrors: number;
  },
  ValidationOutcome
>({
  source: CHILD_SOURCE,
  size: 3,
  memoryMb: 256,
  maxPerOwner: 4,
  maxQueue: 64,
  maxWaitMs: 10_000,
});

// --- The cheap path: small, plain schemas are checked on the spot ---

/**
 * Keywords whose cost is at most about the size of the schema times the size
 * of the data. A schema that uses only these, and is small in every way that
 * matters, cannot take long, so it skips the child processes (and their
 * queue): ordinary parallel calls by one user, or a crowd of users, never
 * wait behind someone else's slow schema. Left out on purpose: `$ref`,
 * `patternProperties`, `propertyNames`, `uniqueItems`, `contains`,
 * `unevaluated*`, `dependent*`, `if`/`then`/`else` and shared definitions.
 */
const CHEAP_KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "items",
  "prefixItems",
  "enum",
  "const",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
  "additionalProperties",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "format",
  "pattern",
  "nullable",
  "$schema",
  "description",
  "title",
  "default",
  "examples",
  "example",
  "deprecated",
  "readOnly",
  "writeOnly",
  "$comment",
]);
const DATA_ONLY = new Set(["default", "examples", "example", "const"]);

// Everything below is small in every way that could make one check costly:
// the number of values (work and error count about their product), the length
// of any name (copied into generated code and into every error path), and
// the total text (copied around by the checker).
const MAX_VALUES = 300;
const MAX_NAME_LENGTH = 100;
const MAX_TEXT = 20_000;
const MAX_LIST = 100;
// Patterns run on RE2, but its fallback matcher can be slow on big patterns
// and long text, so patterns are allowed only when they and the text are tiny.
const MAX_PATTERNS = 3;
const MAX_PATTERN_LENGTH = 60;
const MAX_PATTERN_COUNT = 10;
// RE2's cost grows with the program size times the text in UTF-8 BYTES, so
// patterns are allowed only next to very little text.
const MAX_BYTES_WITH_PATTERN = 300;

interface Shape {
  values: number;
  text: number;
  /** The same text in UTF-8 bytes. */
  bytes: number;
  longestName: number;
}

/** Counts every value, the characters of every string and name, and the longest name. */
function measure(value: unknown, limit: number): Shape {
  const shape: Shape = { values: 0, text: 0, bytes: 0, longestName: 0 };
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const node = stack.pop();
    shape.values += 1;
    if (shape.values > limit) return shape;
    if (typeof node === "string") {
      shape.text += node.length;
      shape.bytes += Buffer.byteLength(node);
    } else if (typeof node === "object" && node !== null) {
      for (const [key, child] of Object.entries(node)) {
        shape.text += key.length;
        shape.bytes += Buffer.byteLength(key);
        if (key.length > shape.longestName) shape.longestName = key.length;
        stack.push(child);
      }
    }
  }
  return shape;
}

/**
 * Nested repetition (a quantified group inside another) is what makes a
 * short pattern's program huge, so a pattern whose groups are quantified at
 * all is not simple enough for the on-the-spot path. Escapes and character
 * classes are set aside first, so `\\)` and `[)]` do not count.
 */
const hasQuantifiedGroup = (pattern: string): boolean =>
  /\)[*+?{]/.test(
    pattern.replace(/\\./g, "x").replace(/\[(?:\\.|[^\]\\])*\]/g, "x"),
  );

const smallPattern = (pattern: string): boolean =>
  pattern.length <= MAX_PATTERN_LENGTH &&
  !hasQuantifiedGroup(pattern) &&
  [...pattern.matchAll(/\{(\d+)(?:,(\d*))?\}/g)].every(
    (m) =>
      Number(m[1]) <= MAX_PATTERN_COUNT &&
      (m[2] === undefined || m[2] === "" || Number(m[2]) <= MAX_PATTERN_COUNT),
  );

/** Tells whether the schema uses only cheap keywords and both sides are small. */
export function isCheap(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): boolean {
  const a = measure(args, MAX_VALUES);
  if (
    a.values > MAX_VALUES ||
    a.text > MAX_TEXT ||
    a.longestName > MAX_NAME_LENGTH
  ) {
    return false;
  }
  const s = measure(schema, MAX_VALUES);
  if (
    s.values > MAX_VALUES ||
    s.text > MAX_TEXT ||
    s.longestName > MAX_NAME_LENGTH
  ) {
    return false;
  }
  let patterns = 0;
  // Each entry: a schema node, and whether it maps names to schemas.
  const stack: Array<[unknown, boolean]> = [[schema, false]];
  while (stack.length > 0) {
    const [node, asMap] = stack.pop()!;
    if (Array.isArray(node)) {
      for (const item of node) stack.push([item, false]);
      continue;
    }
    if (typeof node !== "object" || node === null) continue;
    for (const [key, value] of Object.entries(node)) {
      if (asMap) {
        stack.push([value, false]);
        continue;
      }
      if (!CHEAP_KEYWORDS.has(key)) return false;
      if (key === "pattern") {
        patterns += 1;
        if (
          patterns > MAX_PATTERNS ||
          typeof value !== "string" ||
          !smallPattern(value)
        ) {
          return false;
        }
        continue;
      }
      if (key === "enum" || key === "required") {
        if (!Array.isArray(value) || value.length > MAX_LIST) return false;
        continue;
      }
      if (DATA_ONLY.has(key)) continue;
      stack.push([value, key === "properties"]);
    }
  }
  return patterns === 0 || a.bytes <= MAX_BYTES_WITH_PATTERN;
}

const re2Engine = {
  regExp: Object.assign(
    (pattern: string, flags: string) => new RE2(pattern, flags),
    { code: 'new (require("re2"))' },
  ),
};

const makeInlineAjv = () =>
  new Ajv2020({
    strict: false,
    // The first error only: collecting every error multiplies the number of
    // errors by the length of their paths (a long key repeated at depth).
    allErrors: false,
    validateFormats: false,
    code: re2Engine,
  });

/**
 * The on-the-spot checker keeps compiled checks for recently used schemas
 * (the same tool gives the same schema call after call). Ajv never forgets
 * what it compiled, so the whole instance is replaced every so often rather
 * than trusting `removeSchema`.
 */
let inlineAjv = makeInlineAjv();
const inlineCache = new Map<string, ValidateFunction>();
let inlineCompiles = 0;
const MAX_INLINE_CACHE = 64;
const RECYCLE_AFTER = 300;

/** For tests: how much the on-the-spot checker is holding on to. */
export function inlineStats() {
  return { cached: inlineCache.size, compiles: inlineCompiles };
}

const cutText = (text: string | undefined) =>
  typeof text === "string" ? text.slice(0, 200) : text;

function runInline(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
): ValidationOutcome {
  const key = JSON.stringify(schema);
  let validate = inlineCache.get(key);
  if (!validate) {
    if (
      ++inlineCompiles % RECYCLE_AFTER === 0 ||
      inlineCache.size >= MAX_INLINE_CACHE
    ) {
      inlineAjv = makeInlineAjv();
      inlineCache.clear();
    }
    try {
      validate = inlineAjv.compile(schema);
    } catch (e) {
      inlineAjv = makeInlineAjv();
      inlineCache.clear();
      return {
        kind: "bad_schema",
        message: cutText(e instanceof Error ? e.message : String(e)) ?? "",
      };
    }
    inlineCache.set(key, validate);
  }
  try {
    const valid = validate(args);
    const all = validate.errors ?? [];
    return {
      kind: "done",
      valid,
      total: all.length,
      errors: all.slice(0, MAX_ERRORS).map((e) => ({
        instancePath: cutText(e.instancePath) ?? "",
        message: cutText(e.message),
        missingProperty: cutText(
          e.params["missingProperty"] as string | undefined,
        ),
      })),
    };
  } catch (e) {
    return {
      kind: e instanceof RangeError ? "too_deep" : "failed",
      message: cutText(e instanceof Error ? e.message : String(e)) ?? "",
    };
  }
}

/**
 * Checks `args` against `schema`: small plain schemas on the spot, anything
 * else in a child process. `owner` says whose call this is (a user id), so
 * waiting is shared out fairly between callers.
 */
export async function validateInWorker(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  owner = "anonymous",
  timeoutMs = VALIDATION_TIMEOUT_MS,
): Promise<ValidationOutcome> {
  if (isCheap(schema, args)) return runInline(schema, args);
  let outcome;
  try {
    outcome = await pool.run(
      owner,
      { schema, args, maxErrors: MAX_ERRORS },
      timeoutMs,
    );
  } catch (e) {
    if (e instanceof PoolBusyError) {
      throw new AppError(
        502,
        "busy",
        e.reason === "owner"
          ? "you have too many argument checks running; wait for them to finish"
          : "too many argument checks are waiting; try again shortly",
      );
    }
    throw e;
  }
  if (outcome.kind === "unavailable") {
    throw new AppError(
      502,
      "checker_unavailable",
      "the argument checker could not be started; try again later",
    );
  }
  if (outcome.kind === "expired") {
    throw new AppError(
      502,
      "busy",
      "too many argument checks are waiting; try again shortly",
    );
  }
  if (outcome.kind === "timeout") {
    throw new AppError(
      400,
      "validation_timeout",
      "checking the arguments against this tool's input schema took too long; the schema is too complex to use",
    );
  }
  if (outcome.kind === "crashed") {
    return {
      kind: "failed",
      message: "the schema or arguments are too large to check",
    };
  }
  return outcome.value;
}
