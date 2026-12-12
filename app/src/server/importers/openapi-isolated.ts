import { AppError } from "../errors";
import { PoolBusyError, ProcessPool } from "../isolation/process-pool";
import type { ParsedImport } from "./report";
import { OPENAPI_WORKER_SOURCE } from "./openapi-worker-source";

/**
 * Reading an OpenAPI spec runs code whose cost is set by the person who sent
 * it, on a document the size of a few megabytes: a quadratic corner, a shared
 * value that multiplies, or a plain out-of-memory can hold or kill the whole
 * app. Careful limits inside the parser (budgets, a deadline) stop the cases
 * found so far, but they are patches, so the parser also runs in its own
 * operating-system process with a hard time limit and a memory limit. An
 * import that overruns either is stopped by ending that process; the app keeps
 * running and the user gets a clear 400. (A worker *thread* was tried first
 * and is not enough: on Node 24 an out-of-memory thread can abort the whole
 * process.)
 *
 * A small pool serves waiting imports round-robin across users, and one user
 * may have only a couple in flight.
 */

/** How long one import may run before it is stopped. */
export const IMPORT_TIMEOUT_MS = 12_000;
const MEMORY_LIMIT_MB = 1536;

type Answer =
  | { ok: true; result: ParsedImport }
  | {
      ok: false;
      error: {
        status: 400 | 401 | 404 | 409 | 413 | 415 | 500 | 502;
        code: string;
        message: string;
        issues: Array<{ path: string; message: string }>;
      };
    };

const pool = new ProcessPool<{ content: string }, Answer>({
  source: OPENAPI_WORKER_SOURCE,
  size: 2,
  memoryMb: MEMORY_LIMIT_MB,
  maxPerOwner: 2,
  maxQueue: 32,
  maxWaitMs: 30_000,
});

/**
 * Reads an OpenAPI spec in an isolated process. `owner` says whose import
 * this is (a user id), so waiting is shared out fairly between users.
 */
export async function parseOpenApiIsolated(
  content: string,
  owner = "anonymous",
  timeoutMs = IMPORT_TIMEOUT_MS,
): Promise<ParsedImport> {
  let outcome;
  try {
    outcome = await pool.run(owner, { content }, timeoutMs);
  } catch (e) {
    if (e instanceof PoolBusyError) {
      throw new AppError(
        502,
        "busy",
        e.reason === "owner"
          ? "you already have imports running; wait for them to finish"
          : "too many imports are waiting; try again shortly",
      );
    }
    throw e;
  }
  if (outcome.kind === "unavailable") {
    throw new AppError(
      502,
      "import_unavailable",
      "the import service could not start a worker process; try again later",
    );
  }
  if (outcome.kind === "expired") {
    throw new AppError(
      502,
      "busy",
      "too many imports are waiting; try again shortly",
    );
  }
  if (outcome.kind === "timeout") {
    throw new AppError(
      400,
      "import_timeout",
      "the spec took too long to process; it is too large or too complex",
    );
  }
  if (outcome.kind === "crashed") {
    throw new AppError(
      400,
      "import_too_large",
      "the spec needs more memory than an import may use; it is too large or too complex",
    );
  }
  const answer = outcome.value;
  if (!answer.ok) {
    const e = answer.error;
    // The parser's own limit is on CPU time. Reaching it counts against the
    // caller like a timeout, even though it is a refusal and not a pool
    // failure: a sender whose specs keep costing that much must rank behind
    // others. On a machine with every core busy the same parse uses more CPU
    // time, so a valid spec near the limit can be refused by accident and its
    // sender is charged for it all the same; no per-account rule can tell that
    // one refusal from the one an attacker account gets once every few
    // minutes, and keeping the service available during a flood matters more
    // (see docs/DECISIONS.md, "M2 twenty-second verification").
    if (/took too long/.test(e.message)) pool.penalize(owner);
    throw new AppError(e.status, e.code, e.message, e.issues);
  }
  return answer.result;
}
