import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

/**
 * Runs untrusted-cost work in separate operating-system processes.
 *
 * A worker *thread* is not isolation enough: when it runs out of memory,
 * Node can abort the whole process, taking every user's requests with it. A
 * child process has its own memory limit and can die alone. Each child is a
 * plain `node <file>` that talks over a message channel: it receives
 * `{ id, request }` and answers `{ id, response }`.
 *
 * - A job that runs past its time limit gets its child killed.
 * - A child that dies (out of memory, crash) fails only the job it was running.
 * - A child that asks to retire (it replies `{ id, response, retire: true }`)
 *   is replaced, so slow memory growth inside a child never accumulates.
 * - A child that dies while idle is dropped, never handed the next job.
 * - A child whose parent goes away ends itself (see `CHILD_PRELUDE`).
 * - Waiting jobs are served round-robin across callers, one caller may have
 *   only a few jobs waiting or running, and a job that waits too long is
 *   refused instead of waiting for ever.
 */

export type PoolResult<R> =
  | { kind: "ok"; value: R }
  | { kind: "timeout" }
  | { kind: "crashed" }
  /** The job waited in the queue longer than allowed and was never started. */
  | { kind: "expired" }
  /** No process could be started (no file handles, no disk, no process slots). */
  | { kind: "unavailable" };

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
  /** JavaScript source each child runs. */
  source: string;
  size: number;
  memoryMb: number;
  maxPerOwner: number;
  maxQueue: number;
  /** How long a job may wait in the queue before it is refused. */
  maxWaitMs: number;
  /** Total CPU seconds a child may use over its life before the kernel ends it. */
  cpuSeconds?: number;
}

interface Job<Q, R> {
  owner: string;
  request: Q;
  timeoutMs: number;
  queuedAt: number;
  /** Refuses the job if it is still waiting after `maxWaitMs`. */
  waitTimer?: ReturnType<typeof setTimeout>;
  resolve: (result: PoolResult<R>) => void;
}

interface Slot {
  child: ChildProcess | null;
  busy: boolean;
}

/** Total CPU seconds a child may use over its life before the kernel ends it. */
const CHILD_CPU_SECONDS = 300;
/**
 * How long a failure (a timeout or a crash) keeps counting against a caller:
 * it halves every ten minutes. It has to outlast a flood: with a short memory
 * the accounts of a flood become "cheap" again within minutes, refill the
 * queue as fast as it empties, and shut everyone out, newcomers too.
 */
const FAILURE_HALF_LIFE_MS = 10 * 60_000;
/**
 * A caller whose recent cost is below this counts as costing nothing, both
 * for who goes first and for who may lose a place. It keeps one small,
 * possibly accidental charge (a refusal near a limit on a busy machine, a
 * second of worker time) from ranking an honest account behind newcomers,
 * while a caller that keeps costing (timeouts, crashes, repeated refusals,
 * long jobs) is well above it.
 */
const MIN_COST = 1;
/** Time allowed for a fresh child to start, not charged to the job. */
const START_UP_SECONDS = 1.5;
/** Extra time for the first job of a freshly started child. */
const START_GRACE_MS = 2000;

/** Temporary folders holding child sources, removed when the app exits. */
const folders: string[] = [];
process.once("exit", () => {
  for (const folder of folders) {
    try {
      rmSync(folder, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  }
});

/**
 * Frees space in a map of fading records: drops records that have faded to
 * nothing and, if that is not enough, the oldest ones. Never clears the lot, so
 * a crowd of accounts cannot wipe everyone's record by filling the map.
 */
function trim(
  records: Map<string, { score?: number; secs?: number; at: number }>,
  halfLifeMs: number,
) {
  const now = Date.now();
  const current = (record: { score?: number; secs?: number; at: number }) =>
    (record.score ?? record.secs ?? 0) *
    0.5 ** ((now - record.at) / halfLifeMs);
  for (const [key, record] of records) {
    if (current(record) < 0.05) records.delete(key);
  }
  const excess = records.size - 9_000;
  if (excess <= 0) return;
  // Drop the cheapest records, so the callers that cost the most are the last
  // to be forgotten.
  const cheapest = [...records.entries()]
    .sort((x, y) => current(x[1]) - current(y[1]))
    .slice(0, excess);
  for (const [key] of cheapest) records.delete(key);
}

export class ProcessPool<Q, R> {
  private readonly slots: Slot[];
  private readonly waiting = new Map<string, Job<Q, R>[]>();
  private readonly turn: string[] = [];
  private readonly inFlight = new Map<string, number>();
  private queued = 0;
  private nextId = 1;
  private readonly penalties = new Map<string, { score: number; at: number }>();
  private readonly usage = new Map<string, { secs: number; at: number }>();
  private dispatches = 0;
  /** Jobs each caller has running right now. */
  private readonly running = new Map<string, number>();
  private file: string | null = null;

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
      this.punish(owner, 0.2);
      return Promise.reject(
        new PoolBusyError("owner", "this caller has too many jobs running"),
      );
    }
    // A caller turned away because the queue is full has done nothing wrong, so
    // it is not charged: charging it made an honest caller who retried rank
    // behind the very accounts that were holding the queue's places.
    if (this.queued >= this.options.maxQueue && !this.makeRoomFor(owner)) {
      return Promise.reject(
        new PoolBusyError("queue", "too many jobs are waiting"),
      );
    }
    return new Promise((resolve) => {
      this.inFlight.set(owner, mine + 1);
      this.queued += 1;
      const job: Job<Q, R> = {
        owner,
        request,
        timeoutMs,
        queuedAt: Date.now(),
        resolve,
      };
      // A waiting job is refused when its time is up, even if nobody is ever
      // picked: the limit does not depend on the queue moving.
      job.waitTimer = setTimeout(() => {
        if (this.dropWaiting(job)) {
          this.release(job.owner);
          // Not charged: a job that waited out its time was held up by other
          // callers' jobs, and charging it made a caller stuck behind a flood
          // rank with the accounts causing the flood.
          job.resolve({ kind: "expired" });
        }
      }, this.options.maxWaitMs);
      job.waitTimer.unref();
      const jobs = this.waiting.get(owner);
      if (jobs) jobs.push(job);
      else {
        this.waiting.set(owner, [job]);
        this.turn.push(owner);
      }
      this.pump();
    });
  }

  private release(owner: string) {
    const left = (this.inFlight.get(owner) ?? 1) - 1;
    if (left <= 0) this.inFlight.delete(owner);
    else this.inFlight.set(owner, left);
  }

  /**
   * How much a caller should wait behind others, from what its recent jobs
   * have cost the pool: the seconds its jobs held a child (fading by half every
   * 30 seconds) plus five for each timeout or crash (fading by half every
   * ten minutes). A caller whose jobs are cheap is served first, however many
   * accounts are sending slow work; a caller that keeps children busy, or keeps
   * killing them, is served last and is the first to lose a place when the
   * queue is full. Small values count as zero, so an old failure stops
   * mattering after a few minutes.
   */
  private priorityOf(owner: string): number {
    const now = Date.now();
    const penalty = this.penalties.get(owner);
    const used = this.usage.get(owner);
    const failures = penalty
      ? penalty.score * 0.5 ** ((now - penalty.at) / FAILURE_HALF_LIFE_MS)
      : 0;
    const seconds = used ? used.secs * 0.5 ** ((now - used.at) / 30_000) : 0;
    // A caller that already has a job on a child ranks behind every caller
    // that has nothing running: otherwise a crowd of accounts that have never
    // finished a job (and so cost nothing yet) would all tie with a newcomer.
    // Each job a caller has waiting counts too, so the owners of a full queue
    // do not all look as innocent as a newcomer.
    const waiting = this.waiting.get(owner)?.length ?? 0;
    const cost = seconds + 5 * failures;
    return (
      (cost < MIN_COST ? 0 : cost) +
      2 * (this.running.get(owner) ?? 0) +
      waiting
    );
  }

  /**
   * Counts a failure against a caller (used for failures the pool itself
   * cannot see). `weight` 1 is a timeout or crash; a smaller weight is for a
   * refusal that can be an accident of a busy machine, so one of them is
   * ignored and only repeated ones count (see `MIN_COST`).
   */
  penalize(owner: string, weight = 1) {
    this.punish(owner, weight);
  }

  /**
   * Counts a failure against a caller. Only what a caller's own jobs did
   * counts (a timeout or crash, or going over its own limit); waiting in the
   * queue, being evicted or being turned away because the queue is full are
   * the result of other callers' load, and never cost the caller anything.
   */
  private punish(owner: string, weight = 1) {
    if (this.penalties.size > 10_000)
      trim(this.penalties, FAILURE_HALF_LIFE_MS);
    const now = Date.now();
    const old = this.penalties.get(owner);
    const score = old
      ? old.score * 0.5 ** ((now - old.at) / FAILURE_HALF_LIFE_MS)
      : 0;
    this.penalties.set(owner, { score: score + weight, at: now });
  }

  private charge(owner: string, seconds: number) {
    if (this.usage.size > 10_000) trim(this.usage, 30_000);
    const now = Date.now();
    const old = this.usage.get(owner);
    const before = old ? old.secs * 0.5 ** ((now - old.at) / 30_000) : 0;
    this.usage.set(owner, { secs: before + seconds, at: now });
  }

  /** Removes a job that is still waiting; true if it was there. */
  private dropWaiting(job: Job<Q, R>): boolean {
    const jobs = this.waiting.get(job.owner);
    const at = jobs ? jobs.indexOf(job) : -1;
    if (!jobs || at < 0) return false;
    jobs.splice(at, 1);
    if (jobs.length === 0) {
      this.waiting.delete(job.owner);
      const turnAt = this.turn.indexOf(job.owner);
      if (turnAt >= 0) this.turn.splice(turnAt, 1);
    }
    this.queued -= 1;
    clearTimeout(job.waitTimer);
    return true;
  }

  private nextJob(): Job<Q, R> | undefined {
    if (this.turn.length === 0) return undefined;
    this.dispatches += 1;
    // Every fifth job goes to whoever has waited longest, so no caller can be
    // starved for ever; the rest go to the caller with the lowest priority.
    const fair = this.dispatches % 5 === 0;
    let chosen: Job<Q, R> | undefined;
    let best = Infinity;
    for (const owner of this.turn) {
      const job = this.waiting.get(owner)![0]!;
      const priority = fair ? 0 : this.priorityOf(owner);
      // Equal priorities: the job that has waited longest goes first.
      const key = priority * 1e13 + job.queuedAt;
      if (key < best) {
        best = key;
        chosen = job;
      }
    }
    if (chosen) this.dropWaiting(chosen);
    return chosen;
  }

  /** Makes room by dropping the newest waiting job of the costliest caller, if that is clearly worse than `owner`. */
  private makeRoomFor(owner: string): boolean {
    let worst: string | null = null;
    // The newcomer's own job counts once it is queued (one place), so only an
    // owner clearly worse than that loses a place: equals never throw each
    // other out, and an account that was just thrown out cannot do it back.
    let worstPriority = this.priorityOf(owner) + 1 + 0.5;
    for (const waitingOwner of this.waiting.keys()) {
      const priority = this.priorityOf(waitingOwner);
      if (priority > worstPriority) {
        worst = waitingOwner;
        worstPriority = priority;
      }
    }
    if (worst === null) return false;
    const jobs = this.waiting.get(worst)!;
    const evicted = jobs[jobs.length - 1]!;
    this.dropWaiting(evicted);
    this.release(evicted.owner);
    evicted.resolve({ kind: "expired" });
    return true;
  }

  private pump() {
    for (const slot of this.slots) {
      if (slot.busy) continue;
      const job = this.nextJob();
      if (!job) return;
      slot.busy = true;
      try {
        this.start(slot, job);
      } catch {
        // Nothing could even be started (no file handles, no disk): fail the
        // job and free the slot, never leave it busy for good.
        slot.child = null;
        slot.busy = false;
        this.release(job.owner);
        job.resolve({ kind: "unavailable" });
      }
    }
  }

  /**
   * The child's source is written to a private file once: some systems refuse
   * a single command-line argument over 128 KB, and the import child is far
   * larger than that.
   */
  /** The file exists and has all of its content (it can be emptied by a failed write). */
  private fileIsIntact(file: string): boolean {
    try {
      return statSync(file).size === Buffer.byteLength(this.options.source);
    } catch {
      return false;
    }
  }

  private sourceFile(): string {
    // Checked every time: a temporary-folder cleaner may have removed it, or
    // an earlier write may have failed halfway.
    if (this.file && this.fileIsIntact(this.file)) return this.file;
    this.file = null;
    const dir = mkdtempSync(path.join(tmpdir(), "toolsmith-child-"));
    // Registered before anything is written, so a failed write leaves no
    // folder behind even when removing it fails now.
    folders.push(dir);
    const file = path.join(dir, "child.cjs");
    try {
      writeFileSync(file, this.options.source, { mode: 0o600 });
    } catch (error) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        /* removed at exit */
      }
      throw error;
    }
    this.file = file;
    return file;
  }

  private spawnChild(): ChildProcess {
    const nodeArgs = [
      `--max-old-space-size=${this.options.memoryMb}`,
      // A little deeper than the default, so a deeply nested input is
      // handled as it is in the main process.
      "--stack-size=2000",
      this.sourceFile(),
    ];
    // A child stuck in a long synchronous loop cannot notice that its parent
    // is gone, so the kernel is asked to end it after a fixed amount of CPU
    // time (`ulimit -t`): an orphan burns at most that long.
    // Without a shell (a minimal container image) the child starts directly,
    // without the CPU limit.
    const viaShell = process.platform !== "win32" && existsSync("/bin/sh");
    const child = spawn(
      viaShell ? "/bin/sh" : process.execPath,
      viaShell
        ? [
            "-c",
            `ulimit -t ${this.options.cpuSeconds ?? CHILD_CPU_SECONDS} 2>/dev/null; exec "$0" "$@"`,
            process.execPath,
            ...nodeArgs,
          ]
        : nodeArgs,
      {
        stdio: ["ignore", "ignore", "ignore", "ipc"],
        serialization: "advanced",
      },
    );
    // A failed start reports itself as an `error` event on the next tick; with
    // no listener that is an uncaught exception.
    child.on("error", () => {});
    child.unref();
    // The channel keeps the child referenced; let the app exit regardless.
    (child as unknown as { channel?: { unref(): void } }).channel?.unref();
    // A child that dies while idle must not be handed the next job.
    child.once("exit", () => {
      for (const slot of this.slots) {
        if (slot.child === child && !slot.busy) slot.child = null;
      }
    });
    return child;
  }

  private start(slot: Slot, job: Job<Q, R>) {
    // A fresh process needs a moment to start; that is not the job's time.
    const fresh = slot.child === null;
    const child = (slot.child ??= this.spawnChild());
    if (!child.pid || typeof child.send !== "function") {
      // The system refused to start the process (for example, too many open
      // files): a failed start, not a child to kill.
      slot.child = null;
      throw new Error("child process could not be started");
    }
    const id = this.nextId++;
    const startedAt = Date.now();
    this.running.set(job.owner, (this.running.get(job.owner) ?? 0) + 1);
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
        // `kill` on a child that never started has no pid, and Node then
        // signals the caller's whole process group, the app included.
        if (child.pid) child.kill("SIGKILL");
      }
      slot.busy = false;
      this.release(job.owner);
      const stillRunning = (this.running.get(job.owner) ?? 1) - 1;
      if (stillRunning <= 0) this.running.delete(job.owner);
      else this.running.set(job.owner, stillRunning);
      // The moment a fresh child needs to start is the pool's cost, not the
      // job's: after another caller's timeout killed the child, a tiny job
      // would otherwise be charged a second for the restart.
      const used =
        (Date.now() - startedAt) / 1000 - (fresh ? START_UP_SECONDS : 0);
      this.charge(job.owner, Math.max(0, used));
      if (result.kind === "timeout" || result.kind === "crashed") {
        this.punish(job.owner);
      }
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
      job.timeoutMs + (fresh ? START_GRACE_MS : 0),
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
 * The first lines of a child's source that is not bundled: a helper so the
 * rest of the source can say `serve((request) => response)`, and an exit when
 * the parent goes away (even by SIGKILL).
 */
export const CHILD_PRELUDE = `
process.on("disconnect", () => process.exit(0));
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
