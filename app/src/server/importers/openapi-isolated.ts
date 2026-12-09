import { Worker } from "node:worker_threads";
import { AppError } from "../errors";
import type { ParsedImport } from "./report";
import { OPENAPI_WORKER_SOURCE } from "./openapi-worker-source";

/**
 * Reading an OpenAPI spec runs code whose cost is set by the person who sent
 * it, on a document the size of a few megabytes: a quadratic corner, a shared
 * value that multiplies, or a plain out-of-memory can hold or kill the whole
 * app. Careful limits inside the parser (budgets, a deadline) stop the cases
 * found so far, but they are patches, so the parser also runs in its own
 * worker thread with a hard time limit and a memory limit. An import that
 * overruns either is stopped by ending its worker; the app keeps running and
 * the user gets a clear 400.
 *
 * A small pool serves waiting imports round-robin across users, and one user
 * may have only a couple in flight.
 */

/** How long one import may run before it is stopped. */
export const IMPORT_TIMEOUT_MS = 12_000;
const POOL_SIZE = 2;
const MAX_PER_OWNER = 2;
const MAX_QUEUE = 16;
const MEMORY_LIMIT_MB = 1024;

interface Job {
  owner: string;
  content: string;
  timeoutMs: number;
  resolve: (result: ParsedImport) => void;
  reject: (error: unknown) => void;
}

interface Slot {
  worker: Worker | null;
  busy: boolean;
}

type WorkerMessage =
  | { id: number; ok: true; result: ParsedImport }
  | {
      id: number;
      ok: false;
      error: {
        status: 400 | 401 | 404 | 409 | 413 | 415 | 500 | 502;
        code: string;
        message: string;
        issues: Array<{ path: string; message: string }>;
      };
    };

const slots: Slot[] = Array.from({ length: POOL_SIZE }, () => ({
  worker: null,
  busy: false,
}));
const waiting = new Map<string, Job[]>();
const turn: string[] = [];
const inFlight = new Map<string, number>();
let queued = 0;

function startWorker(): Worker {
  const w = new Worker(OPENAPI_WORKER_SOURCE, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: MEMORY_LIMIT_MB },
  });
  w.unref();
  return w;
}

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
  const onMessage = (message: WorkerMessage) => {
    if (message.id !== id) return;
    if (message.ok) done(() => job.resolve(message.result), false);
    else {
      const e = message.error;
      done(
        () => job.reject(new AppError(e.status, e.code, e.message, e.issues)),
        false,
      );
    }
  };
  const tooBig = () =>
    new AppError(
      400,
      "import_too_large",
      "the spec needs more memory than an import may use; it is too large or too complex",
    );
  const onError = () => done(() => job.reject(tooBig()), true);
  const onExit = () => done(() => job.reject(tooBig()), true);
  const timer = setTimeout(
    () =>
      done(
        () =>
          job.reject(
            new AppError(
              400,
              "import_timeout",
              "the spec took too long to process; it is too large or too complex",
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
    current.postMessage({ id, content: job.content });
  } catch {
    done(() => job.reject(tooBig()), true);
  }
}

/**
 * Reads an OpenAPI spec in an isolated worker. `owner` says whose import this
 * is (a user id), so waiting is shared out fairly between users.
 */
export function parseOpenApiIsolated(
  content: string,
  owner = "anonymous",
  timeoutMs = IMPORT_TIMEOUT_MS,
): Promise<ParsedImport> {
  const mine = inFlight.get(owner) ?? 0;
  if (mine >= MAX_PER_OWNER || queued >= MAX_QUEUE) {
    return Promise.reject(
      new AppError(
        502,
        "busy",
        mine >= MAX_PER_OWNER
          ? "you already have imports running; wait for them to finish"
          : "too many imports are waiting; try again shortly",
      ),
    );
  }
  return new Promise((resolve, reject) => {
    inFlight.set(owner, mine + 1);
    queued += 1;
    const job: Job = { owner, content, timeoutMs, resolve, reject };
    const jobs = waiting.get(owner);
    if (jobs) jobs.push(job);
    else {
      waiting.set(owner, [job]);
      turn.push(owner);
    }
    pump();
  });
}
