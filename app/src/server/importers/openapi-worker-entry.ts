import { AppError } from "../errors";
import { parseOpenApi } from "./openapi";

/**
 * The code that runs inside the import child process (see
 * `openapi-isolated.ts`). It is bundled, with everything it needs, by
 * `scripts/build-import-worker.mjs` into `openapi-worker-source.ts`; do not
 * import this file from the app.
 */
// A child whose parent has gone away (even by SIGKILL) ends too.
process.on("disconnect", () => process.exit(0));

function cpuSeconds(): number {
  const usage = process.cpuUsage();
  return (usage.user + usage.system) / 1e6;
}

let served = 0;
/** After this many imports the child retires and a fresh one takes over. */
const RETIRE_AFTER = 20;

process.on(
  "message",
  (message: { id: number; request: { content: string } }) => {
    const { id, request } = message;
    let response: unknown;
    try {
      response = { ok: true, result: parseOpenApi(request.content) };
    } catch (e) {
      if (e instanceof AppError) {
        response = {
          ok: false,
          error: {
            status: e.status,
            code: e.code,
            message: e.message,
            issues: e.issues,
          },
        };
      } else {
        const deep = e instanceof RangeError;
        response = {
          ok: false,
          error: {
            status: deep ? 400 : 500,
            code: deep ? "too_complex" : "internal",
            message: deep
              ? "the spec is too deeply nested or too large to process"
              : "internal error",
            issues: [],
          },
        };
      }
    }
    served += 1;
    process.send!({
      id,
      response,
      // Retire after enough jobs, or when memory (heap or not) is large.
      retire:
        served >= RETIRE_AFTER ||
        process.memoryUsage().rss > 1024 * 1024 * 1024 ||
        // Well before the kernel's 300 CPU-second limit ends this process.
        cpuSeconds() > 120,
    });
  },
);
