import { parentPort } from "node:worker_threads";
import { AppError } from "../errors";
import { parseOpenApi } from "./openapi";

/**
 * The code that runs inside the import worker (see `openapi-isolated.ts`).
 * It is bundled, with everything it needs, by `scripts/build-import-worker.mjs`
 * into `openapi-worker-source.ts`; do not import this file from the app.
 */
parentPort!.on(
  "message",
  ({ id, content }: { id: number; content: string }) => {
    try {
      parentPort!.postMessage({ id, ok: true, result: parseOpenApi(content) });
    } catch (e) {
      if (e instanceof AppError) {
        parentPort!.postMessage({
          id,
          ok: false,
          error: {
            status: e.status,
            code: e.code,
            message: e.message,
            issues: e.issues,
          },
        });
      } else {
        parentPort!.postMessage({
          id,
          ok: false,
          error: {
            status: e instanceof RangeError ? 400 : 500,
            code: e instanceof RangeError ? "too_complex" : "internal",
            message:
              e instanceof RangeError
                ? "the spec is too deeply nested or too large to process"
                : "internal error",
            issues: [],
          },
        });
      }
    }
  },
);
