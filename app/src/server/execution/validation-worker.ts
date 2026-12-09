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
 * request. So the check runs in separate worker threads with a hard time
 * limit; a check that overruns is stopped by terminating its worker, and the
 * call is refused.
 *
 * Fairness: a small pool of workers serves the waiting checks round-robin
 * across callers, and one caller may have only a few checks waiting or
 * running, so one user's flood cannot starve everyone else's calls.
 *
 * The worker is plain JavaScript in a string so it needs no separate build
 * step. It loads Ajv and RE2 (a regular-expression engine that cannot
 * backtrack catastrophically) from node_modules, like the rest of the app.
 * It sends back at most a few short error messages, so a schema that fails in
 * a million places cannot flood the main thread with its answer.
 */
const WORKER_SOURCE = `
const { parentPort } = require("node:worker_threads");
const Ajv2020 = require("ajv/dist/2020.js");
const RE2 = require("re2");
const Ctor = Ajv2020.default || Ajv2020;
const makeAjv = () =>
  new Ctor({
    strict: false,
    allErrors: true,
    code: {
      regExp: Object.assign((pattern, flags) => new RE2(pattern, flags), {
        code: 'new (require("re2"))',
      }),
    },
  });
let ajv = makeAjv();
const cut = (text) => (typeof text === "string" ? text.slice(0, 200) : text);
parentPort.on("message", ({ id, schema, args, maxErrors }) => {
  let validate;
  try {
    validate = ajv.compile(schema);
  } catch (e) {
    // A failed compile can leave its $id registered; start from a clean slate.
    ajv = makeAjv();
    parentPort.postMessage({ id, kind: "bad_schema", message: cut(String((e && e.message) || e)) });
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
    parentPort.postMessage({ id, kind: "done", valid, errors, total: all.length });
  } catch (e) {
    parentPort.postMessage({
      id,
      kind: e instanceof RangeError ? "too_deep" : "failed",
      message: cut(String((e && e.message) || e)),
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
  | { kind: "done"; valid: boolean; errors: ValidationIssue[]; total: number }
  | { kind: "bad_schema" | "too_deep" | "failed"; message: string };

/** How long one check may run before it is stopped. */
export const VALIDATION_TIMEOUT_MS = 2000;
/** Errors returned per check; the rest are only counted. */
const MAX_ERRORS = 20;
const POOL_SIZE = 3;
/** Checks one caller may have waiting or running at once. */
const MAX_PER_OWNER = 4;
/** Checks waiting in total. */
const MAX_QUEUE = 64;

interface Job {
  owner: string;
  schema: Record<string, unknown>;
  args: Record<string, unknown>;
  timeoutMs: number;
  resolve: (outcome: ValidationOutcome) => void;
  reject: (error: unknown) => void;
}

interface Slot {
  worker: Worker | null;
  busy: boolean;
}

const slots: Slot[] = Array.from({ length: POOL_SIZE }, () => ({
  worker: null,
  busy: false,
}));
/** Waiting jobs by owner, and the order owners take turns in. */
const waiting = new Map<string, Job[]>();
const turn: string[] = [];
/** Waiting plus running checks per owner. */
const inFlight = new Map<string, number>();
let queued = 0;

function startWorker(): Worker {
  const w = new Worker(WORKER_SOURCE, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 256 },
  });
  w.unref();
  return w;
}

/** Takes the next job, giving each caller with waiting checks a turn. */
function nextJob(): Job | undefined {
  while (turn.length > 0) {
    const owner = turn.shift()!;
    const jobs = waiting.get(owner);
    const job = jobs?.shift();
    if (!jobs || !job) {
      waiting.delete(owner);
      continue;
    }
    if (jobs.length > 0) turn.push(owner);
    else waiting.delete(owner);
    queued -= 1;
    return job;
  }
  return undefined;
}

function pump() {
  for (const slot of slots) {
    if (slot.busy) continue;
    const job = nextJob();
    if (!job) return;
    slot.busy = true;
    run(slot, job);
  }
}

function run(slot: Slot, job: Job) {
  slot.worker ??= startWorker();
  const current = slot.worker;
  const id = Math.random();
  let finished = false;
  const done = (action: () => void, discard: boolean) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    current.off("message", onMessage);
    current.off("error", onError);
    current.off("exit", onExit);
    if (discard) {
      if (slot.worker === current) slot.worker = null;
      void current.terminate();
    }
    slot.busy = false;
    const left = (inFlight.get(job.owner) ?? 1) - 1;
    if (left <= 0) inFlight.delete(job.owner);
    else inFlight.set(job.owner, left);
    action();
    pump();
  };
  const onMessage = (message: { id: number } & ValidationOutcome) => {
    if (message.id === id) done(() => job.resolve(message), false);
  };
  const onError = () =>
    done(
      () =>
        job.resolve({
          kind: "failed",
          message: "the checker stopped unexpectedly",
        }),
      true,
    );
  const onExit = () =>
    done(
      () =>
        job.resolve({
          kind: "failed",
          message: "the checker stopped unexpectedly",
        }),
      true,
    );
  const timer = setTimeout(
    () =>
      done(
        () =>
          job.reject(
            new AppError(
              400,
              "validation_timeout",
              "checking the arguments against this tool's input schema took too long; the schema is too complex to use",
            ),
          ),
        true,
      ),
    job.timeoutMs,
  );
  current.on("message", onMessage);
  current.on("error", onError);
  current.on("exit", onExit);
  try {
    current.postMessage({
      id,
      schema: job.schema,
      args: job.args,
      maxErrors: MAX_ERRORS,
    });
  } catch {
    done(
      () =>
        job.resolve({
          kind: "failed",
          message: "the arguments cannot be passed to the checker",
        }),
      true,
    );
  }
}

/**
 * Checks `args` against `schema` in a worker. `owner` says whose call this
 * is (a user id), so waiting is shared out fairly between callers.
 */
export function validateInWorker(
  schema: Record<string, unknown>,
  args: Record<string, unknown>,
  owner = "anonymous",
  timeoutMs = VALIDATION_TIMEOUT_MS,
): Promise<ValidationOutcome> {
  const mine = inFlight.get(owner) ?? 0;
  if (mine >= MAX_PER_OWNER || queued >= MAX_QUEUE) {
    return Promise.reject(
      new AppError(
        502,
        "busy",
        mine >= MAX_PER_OWNER
          ? "you have too many argument checks running; wait for them to finish"
          : "too many argument checks are waiting; try again shortly",
      ),
    );
  }
  return new Promise((resolve, reject) => {
    inFlight.set(owner, mine + 1);
    queued += 1;
    const jobs = waiting.get(owner);
    const job: Job = { owner, schema, args, timeoutMs, resolve, reject };
    if (jobs) jobs.push(job);
    else {
      waiting.set(owner, [job]);
      turn.push(owner);
    }
    pump();
  });
}
