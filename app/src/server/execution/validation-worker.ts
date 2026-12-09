import { Worker } from "node:worker_threads";
import { AppError } from "../errors";
// The worker loads these by name from a string, which the build cannot see.
// Importing them here makes the production build copy them into its output.
import "ajv/dist/2020.js";
import "re2";

/**
 * Checking arguments against a tool's input schema runs code whose cost is
 * set by the caller: a schema can be small and still take exponential time
 * (references that fan out), or multiply a few caps together (many patterns
 * times many keys). On the app's single thread that would hold every other
 * request. So the check runs in a separate worker thread with a hard time
 * limit; a check that overruns is stopped by terminating the worker, and the
 * call is refused.
 *
 * The worker is plain JavaScript in a string so it needs no separate build
 * step. It loads Ajv and RE2 (a regular-expression engine that cannot
 * backtrack catastrophically) from node_modules, like the rest of the app.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
const Ajv2020 = require("ajv/dist/2020.js");
const RE2 = require("re2");
const Ctor = Ajv2020.default || Ajv2020;
const ajv = new Ctor({
  strict: false,
  allErrors: true,
  code: {
    regExp: Object.assign((pattern, flags) => new RE2(pattern, flags), {
      code: 'new (require("re2"))',
    }),
  },
});
parentPort.on("message", ({ id, schema, args }) => {
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    parentPort.postMessage({ id, kind: "bad_schema", message: String((e && e.message) || e) });
    return;
  }
  try {
    const valid = validate(args);
    const errors = (validate.errors || []).map((e) => ({
      instancePath: e.instancePath,
      message: e.message,
      missingProperty: e.params && e.params.missingProperty,
    }));
    parentPort.postMessage({ id, kind: "done", valid, errors });
  } catch (e) {
    parentPort.postMessage({
      id,
      kind: e instanceof RangeError ? "too_deep" : "failed",
      message: String((e && e.message) || e),
    });
  } finally {
    ajv.removeSchema(schema);
  }
});
`;

export interface ValidationIssue {
  instancePath: string;
  message?: string;
  missingProperty?: string;
}

export type ValidationOutcome =
  | { kind: "done"; valid: boolean; errors: ValidationIssue[] }
  | { kind: "bad_schema" | "too_deep" | "failed"; message: string };

/** How long one check may run before it is stopped. */
export const VALIDATION_TIMEOUT_MS = 2000;
/** Checks waiting behind the running one; more than this are refused at once. */
const MAX_QUEUE = 64;

let worker: Worker | null = null;
let queued = 0;
let tail: Promise<unknown> = Promise.resolve();

function startWorker(): Worker {
  const w = new Worker(WORKER_SOURCE, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  w.unref();
  return w;
}

function runOne(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<ValidationOutcome> {
  return new Promise((resolve, reject) => {
    worker ??= startWorker();
    const current = worker;
    const id = Math.random();
    const finish = () => {
      clearTimeout(timer);
      current.off("message", onMessage);
      current.off("error", onError);
      current.off("exit", onExit);
    };
    const abandon = () => {
      if (worker === current) worker = null;
      void current.terminate();
    };
    const onMessage = (message: { id: number } & ValidationOutcome) => {
      if (message.id !== id) return;
      finish();
      resolve(message);
    };
    const onError = () => {
      finish();
      abandon();
      resolve({ kind: "failed", message: "the checker stopped unexpectedly" });
    };
    const onExit = () => {
      finish();
      if (worker === current) worker = null;
      resolve({ kind: "failed", message: "the checker stopped unexpectedly" });
    };
    const timer = setTimeout(() => {
      finish();
      abandon();
      reject(
        new AppError(
          400,
          "validation_timeout",
          "checking the arguments against this tool's input schema took too long; the schema is too complex to use",
        ),
      );
    }, timeoutMs);
    current.on("message", onMessage);
    current.on("error", onError);
    current.on("exit", onExit);
    try {
      current.postMessage({ id, schema, args });
    } catch {
      finish();
      abandon();
      resolve({
        kind: "failed",
        message: "the arguments cannot be passed to the checker",
      });
    }
  });
}

/** Checks `args` against `schema` in the worker, one check at a time. */
export function validateInWorker(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  timeoutMs = VALIDATION_TIMEOUT_MS,
): Promise<ValidationOutcome> {
  if (queued >= MAX_QUEUE) {
    return Promise.reject(
      new AppError(
        502,
        "busy",
        "too many argument checks are waiting; try again shortly",
      ),
    );
  }
  queued += 1;
  const result = tail.then(() => runOne(schema, args, timeoutMs));
  tail = result.then(
    () => undefined,
    () => undefined,
  );
  return result.finally(() => {
    queued -= 1;
  });
}
