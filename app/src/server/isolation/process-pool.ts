import { spawn, type ChildProcess } from "node:child_process";

/**
 * Runs untrusted-cost work in separate operating-system processes.
 *
 * A worker *thread* is not isolation enough: when it runs out of memory,
 * Node can abort the whole process, taking every user's requests with it. A
 * child process has its own memory limit and can die alone. Each child is a
 * plain `node -e <source>` that talks over a message channel: it receives
 * `{ id, request }` and answers `{ id, response }`.
 *
 * - A job that runs past its time limit gets its child killed.
 * - A child that dies (out of memory, crash) fails only the job it was running.
 * - A child that asks to retire (it replies `{ id, response, retire: true }`)
 *   is replaced, so slow memory growth inside a child never accumulates.
 * - Waiting jobs are served round-robin across callers, and one caller may
 *   have only a few jobs waiting or running, so one user's flood cannot starve
 *   the others.
 */

export type PoolResult<R> =
  { kind: "ok"; value: R } | { kind: "timeout" } | { kind: "crashed" };

/** Thrown when a caller has too many jobs, or too many are waiting. */
export class PoolBusyError extends Error {
  constructor(
    readonly reason: "owner" | "queue",
    message: string,
  ) {
    super(message);
  }
}

export interface PoolOptions {
  /** JavaScript source each child runs (`node -e`). */
  source: string;
  size: number;
  memoryMb: number;
  maxPerOwner: number;
  maxQueue: number;
}

interface Job<Q, R> {
  owner: string;
  request: Q;
  timeoutMs: number;
  resolve: (result: PoolResult<R>) => void;
}

interface Slot {
  child: ChildProcess | null;
  busy: boolean;
}

export class ProcessPool<Q, R> {
  private readonly slots: Slot[];
  private readonly waiting = new Map<string, Job<Q, R>[]>();
  private readonly turn: string[] = [];
  private readonly inFlight = new Map<string, number>();
  private queued = 0;
  private nextId = 1;

  constructor(private readonly options: PoolOptions) {
    this.slots = Array.from({ length: options.size }, () => ({
      child: null,
      busy: false,
    }));
  }

  /** Runs one job. Rejects with `PoolBusyError` if limits are exceeded. */
  run(owner: string, request: Q, timeoutMs: number): Promise<PoolResult<R>> {
    const mine = this.inFlight.get(owner) ?? 0;
    if (mine >= this.options.maxPerOwner) {
      return Promise.reject(
        new PoolBusyError("owner", "this caller has too many jobs running"),
      );
    }
    if (this.queued >= this.options.maxQueue) {
      return Promise.reject(
        new PoolBusyError("queue", "too many jobs are waiting"),
      );
    }
    return new Promise((resolve) => {
      this.inFlight.set(owner, mine + 1);
      this.queued += 1;
      const job: Job<Q, R> = { owner, request, timeoutMs, resolve };
      const jobs = this.waiting.get(owner);
      if (jobs) jobs.push(job);
      else {
        this.waiting.set(owner, [job]);
        this.turn.push(owner);
      }
      this.pump();
    });
  }

  private nextJob(): Job<Q, R> | undefined {
    while (this.turn.length > 0) {
      const owner = this.turn.shift()!;
      const jobs = this.waiting.get(owner);
      const job = jobs?.shift();
      if (!jobs || !job) {
        this.waiting.delete(owner);
        continue;
      }
      if (jobs.length > 0) this.turn.push(owner);
      else this.waiting.delete(owner);
      this.queued -= 1;
      return job;
    }
    return undefined;
  }

  private pump() {
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const job = this.nextJob();
      if (!job) return;
      slot.busy = true;
      this.start(slot, job);
    }
  }

  private spawnChild(): ChildProcess {
    const child = spawn(
      process.execPath,
      [
        `--max-old-space-size=${this.options.memoryMb}`,
        "-e",
        this.options.source,
      ],
      {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
      },
    );
    child.unref();
    // The channel keeps the child referenced; let the app exit regardless.
    (child as unknown as { channel?: { unref(): void } }).channel?.unref();
    return child;
  }

  private start(slot: Slot, job: Job<Q, R>) {
    const child = (slot.child ??= this.spawnChild());
    const id = this.nextId++;
    let finished = false;
    const finish = (result: PoolResult<R>, discard: boolean) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("error", onGone);
      child.off("exit", onGone);
      if (discard) {
        if (slot.child === child) slot.child = null;
        child.kill("SIGKILL");
      }
      slot.busy = false;
      const left = (this.inFlight.get(job.owner) ?? 1) - 1;
      if (left <= 0) this.inFlight.delete(job.owner);
      else this.inFlight.set(job.owner, left);
      job.resolve(result);
      this.pump();
    };
    const onMessage = (message: {
      id: number;
      response: R;
      retire?: boolean;
    }) => {
      if (message.id !== id) return;
      finish({ kind: "ok", value: message.response }, message.retire === true);
    };
    const onGone = () => finish({ kind: "crashed" }, true);
    const timer = setTimeout(
      () => finish({ kind: "timeout" }, true),
      job.timeoutMs,
    );
    child.on("message", onMessage);
    child.on("error", onGone);
    child.on("exit", onGone);
    try {
      child.send({ id, request: job.request }, (error) => {
        if (error) onGone();
      });
    } catch {
      onGone();
    }
  }
}

/**
 * The first lines of every child's source: a tiny helper so the rest of the
 * source can say `serve((request) => response)`.
 */
export const CHILD_PRELUDE = `
const serve = (handle, retireAfter) => {
  let served = 0;
  process.on("message", ({ id, request }) => {
    let response;
    try {
      response = handle(request);
    } catch (e) {
      response = { kind: "failed", message: String((e && e.message) || e).slice(0, 200) };
    }
    served += 1;
    process.send({ id, response, retire: retireAfter ? served >= retireAfter : false });
  });
};
`;
