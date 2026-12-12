import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
import {
  PoolBusyError,
  ProcessPool,
} from "../src/server/isolation/process-pool";

/** Work done in a child process cannot take the app down. */

const ECHO = `process.on("message", ({ id, request }) => process.send({ id, response: request, retire: request.retire === true }));`;
const EAT_MEMORY = `
const hold = [];
process.on("message", () => { for (;;) hold.push(new Array(1_000_000).fill(1)); });
`;
const HANG = `process.on("message", () => { for (;;) {} });`;

describe("process pool", () => {
  test("test_M3_isolation_a_child_that_runs_out_of_memory_dies_alone", async () => {
    const pool = new ProcessPool<unknown, unknown>({
      source: EAT_MEMORY,
      size: 1,
      memoryMb: 64,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    const outcome = await pool.run("a", {}, 20_000);
    expect(outcome.kind).toBe("crashed");
    // This very process is alive, and the pool can start a new child.
    const again = await pool.run("a", {}, 20_000);
    expect(again.kind).toBe("crashed");
  }, 60_000);

  test("test_M3_isolation_a_child_that_overruns_its_time_is_killed", async () => {
    const pool = new ProcessPool<unknown, unknown>({
      source: HANG,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    const started = Date.now();
    const outcome = await pool.run("a", {}, 300);
    expect(outcome.kind).toBe("timeout");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("test_M3_isolation_answers_come_back_and_a_retiring_child_is_replaced", async () => {
    const pool = new ProcessPool<
      { n: number; retire?: boolean },
      { n: number }
    >({
      source: ECHO,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    expect(await pool.run("a", { n: 1, retire: true }, 10_000)).toEqual({
      kind: "ok",
      value: { n: 1, retire: true },
    });
    expect(await pool.run("a", { n: 2 }, 10_000)).toEqual({
      kind: "ok",
      value: { n: 2 },
    });
  });

  test("test_M3_isolation_one_caller_cannot_fill_the_pool", async () => {
    const pool = new ProcessPool<unknown, unknown>({
      source: HANG,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 2,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    const first = [pool.run("greedy", {}, 400), pool.run("greedy", {}, 400)];
    await expect(pool.run("greedy", {}, 400)).rejects.toBeInstanceOf(
      PoolBusyError,
    );
    // Another caller still gets in.
    const other = pool.run("polite", {}, 400);
    await Promise.all([...first, other]);
  }, 20_000);

  test("test_M3_isolation_a_child_source_over_128_kb_can_start", async () => {
    // Some systems refuse one command-line argument over 128 KB.
    const padding = `// ${"x".repeat(400_000)}\n`;
    const pool = new ProcessPool<{ n: number }, { n: number }>({
      source: padding + ECHO,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    expect(await pool.run("a", { n: 7 }, 10_000)).toEqual({
      kind: "ok",
      value: { n: 7 },
    });
  });

  test("test_M3_isolation_a_job_that_waits_too_long_is_refused_not_run", async () => {
    const pool = new ProcessPool<unknown, unknown>({
      source: HANG,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 100,
    });
    const first = pool.run("a", {}, 600);
    const second = pool.run("b", {}, 600);
    expect((await first).kind).toBe("timeout");
    expect((await second).kind).toBe("expired");
  }, 20_000);

  test("test_M3_isolation_a_child_that_died_while_idle_is_not_given_the_next_job", async () => {
    const DIE_AFTER_ANSWER = `process.on("message", ({ id, request }) => { process.send({ id, response: request }); setTimeout(() => process.exit(1), 50); });`;
    const pool = new ProcessPool<{ n: number }, { n: number }>({
      source: DIE_AFTER_ANSWER,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    expect((await pool.run("a", { n: 1 }, 10_000)).kind).toBe("ok");
    await new Promise((r) => setTimeout(r, 300));
    expect((await pool.run("a", { n: 2 }, 10_000)).kind).toBe("ok");
  }, 20_000);

  test("test_M3_isolation_a_failed_start_frees_the_slot_and_does_not_signal_anyone", async () => {
    const saved = process.env["TMPDIR"];
    const pool = new ProcessPool<{ n: number }, { n: number }>({
      source: ECHO,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
    });
    // The temporary folder cannot be made, so nothing can start.
    process.env["TMPDIR"] = "/nonexistent/for/this/test";
    try {
      for (let i = 0; i < 4; i++) {
        expect((await pool.run("a", { n: i }, 5000)).kind).toBe("unavailable");
      }
    } finally {
      if (saved === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = saved;
    }
    // Four failures in a row did not use up the slot or the caller's limit.
    expect((await pool.run("a", { n: 9 }, 10_000)).kind).toBe("ok");
  }, 30_000);

  test("test_M3_isolation_the_kernel_ends_a_child_that_spins_even_if_nobody_kills_it", async () => {
    const pool = new ProcessPool<unknown, unknown>({
      source: HANG,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 8,
      maxWaitMs: 30_000,
      cpuSeconds: 1,
    });
    const started = Date.now();
    // A long time limit: only the kernel's CPU limit can end this child.
    const outcome = await pool.run("a", {}, 60_000);
    expect(outcome.kind).toBe("crashed");
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  test("test_M3_isolation_a_removed_source_file_is_written_again", async () => {
    const saved = process.env["TMPDIR"];
    const mine = mkdtempSync(path.join(os.tmpdir(), "pool-test-"));
    process.env["TMPDIR"] = mine;
    try {
      const pool = new ProcessPool<
        { n: number; retire?: boolean },
        { n: number }
      >({
        source: ECHO,
        size: 1,
        memoryMb: 128,
        maxPerOwner: 4,
        maxQueue: 8,
        maxWaitMs: 30_000,
      });
      // The first child retires after its answer, so the next job needs a new one.
      expect((await pool.run("a", { n: 1, retire: true }, 10_000)).kind).toBe(
        "ok",
      );
      // A temporary-folder cleaner removes everything.
      for (const entry of readdirSync(mine)) {
        rmSync(path.join(mine, entry), { recursive: true, force: true });
      }
      expect((await pool.run("a", { n: 2 }, 10_000)).kind).toBe("ok");
    } finally {
      if (saved === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = saved;
      rmSync(mine, { recursive: true, force: true });
    }
  }, 30_000);

  test("test_M3_isolation_an_emptied_source_file_is_written_again", async () => {
    const saved = process.env["TMPDIR"];
    const mine = mkdtempSync(path.join(os.tmpdir(), "pool-test-"));
    process.env["TMPDIR"] = mine;
    try {
      const pool = new ProcessPool<
        { n: number; retire?: boolean },
        { n: number }
      >({
        source: ECHO,
        size: 1,
        memoryMb: 128,
        maxPerOwner: 4,
        maxQueue: 8,
        maxWaitMs: 30_000,
      });
      expect((await pool.run("a", { n: 1, retire: true }, 10_000)).kind).toBe(
        "ok",
      );
      // Empty the file (a failed write could leave it so).
      for (const folder of readdirSync(mine)) {
        writeFileSync(path.join(mine, folder, "child.cjs"), "");
      }
      expect((await pool.run("a", { n: 2 }, 10_000)).kind).toBe("ok");
    } finally {
      if (saved === undefined) delete process.env["TMPDIR"];
      else process.env["TMPDIR"] = saved;
      rmSync(mine, { recursive: true, force: true });
    }
  }, 30_000);

  test("test_M3_isolation_a_caller_whose_jobs_keep_timing_out_is_served_last", async () => {
    const SLOW_OR_FAST = `process.on("message", ({ id, request }) => { if (request.hang) { for (;;) {} } process.send({ id, response: request }); });`;
    const pool = new ProcessPool<
      { hang?: boolean; who: string },
      { who: string }
    >({
      source: SLOW_OR_FAST,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 4,
      maxQueue: 100,
      maxWaitMs: 60_000,
    });
    // The attacker's hanging jobs time out and earn a penalty.
    for (let i = 0; i < 2; i++) {
      expect(
        (await pool.run("attacker", { hang: true, who: "attacker" }, 200)).kind,
      ).toBe("timeout");
    }
    // Both now wait behind a running job; the victim must start first.
    const order: string[] = [];
    const blocker = pool.run("someone", { who: "blocker" }, 10_000);
    const a = pool
      .run("attacker", { who: "attacker" }, 10_000)
      .then((r) => (order.push("attacker"), r));
    const v = pool
      .run("victim", { who: "victim" }, 10_000)
      .then((r) => (order.push("victim"), r));
    await Promise.all([blocker, a, v]);
    expect(order).toEqual(["victim", "attacker"]);
  }, 60_000);

  test("test_M3_isolation_a_full_queue_makes_room_for_an_innocent_caller", async () => {
    const SLOW_OR_FAST = `process.on("message", ({ id, request }) => { if (request.hang) { for (;;) {} } process.send({ id, response: request }); });`;
    const pool = new ProcessPool<
      { hang?: boolean; who: string },
      { who: string }
    >({
      source: SLOW_OR_FAST,
      size: 1,
      memoryMb: 128,
      maxPerOwner: 10,
      maxQueue: 3,
      maxWaitMs: 60_000,
    });
    expect((await pool.run("bad", { hang: true, who: "bad" }, 200)).kind).toBe(
      "timeout",
    );
    const running = pool.run("bad", { hang: true, who: "bad" }, 500);
    const queued = [1, 2, 3].map(() => pool.run("bad", { who: "bad" }, 5000));
    // The queue is full of the penalised caller's jobs; a clean caller gets in.
    const victim = await pool.run("victim", { who: "victim" }, 10_000);
    expect(victim.kind).toBe("ok");
    const results = await Promise.all([running, ...queued]);
    expect(results.some((r) => r.kind === "expired")).toBe(true);
  }, 60_000);

  const WORK = `process.on("message", ({ id, request }) => { const end = Date.now() + (request.ms || 0); while (Date.now() < end) {} process.send({ id, response: request }); });`;
  const workPool = (maxQueue = 100, maxWaitMs = 60_000, size = 1) =>
    new ProcessPool<{ ms?: number; who: string }, { who: string }>({
      source: WORK,
      size,
      memoryMb: 128,
      maxPerOwner: 10,
      maxQueue,
      maxWaitMs,
    });

  test("test_M3_isolation_a_waiting_job_is_refused_on_time_even_if_it_is_never_picked", async () => {
    const pool = workPool(100, 1500);
    // Three clean callers keep the only child busy with short jobs, so the
    // fourth caller's job is never the next one chosen by priority.
    const stop = Date.now() + 6000;
    const keepBusy = async (who: string) => {
      while (Date.now() < stop) {
        await pool.run(who, { ms: 200, who }, 10_000).catch(() => undefined);
      }
    };
    const loops = ["c1", "c2", "c3"].map(keepBusy);
    await new Promise((r) => setTimeout(r, 300));
    const started = Date.now();
    const honest = await pool.run("honest", { who: "honest" }, 10_000);
    const waited = Date.now() - started;
    await Promise.all(loops);
    // Either it got its turn or it was refused on time: never left waiting
    // for the whole six seconds.
    expect(["ok", "expired"]).toContain(honest.kind);
    expect(waited).toBeLessThan(3500);
  }, 40_000);

  test("test_M3_isolation_a_caller_whose_jobs_are_slow_but_never_time_out_is_served_after_a_cheap_caller", async () => {
    const pool = workPool();
    // The slow caller's finished jobs make it costly (four jobs, so the blocker below is the fifth dispatch and the next pick is by priority, not the fair-turn rule).
    for (let i = 0; i < 4; i++) {
      expect(
        (await pool.run("slow", { ms: 400, who: "slow" }, 10_000)).kind,
      ).toBe("ok");
    }
    const order: string[] = [];
    const blocker = pool.run("blocker", { ms: 300, who: "blocker" }, 10_000);
    const a = pool
      .run("slow", { who: "slow" }, 10_000)
      .then((r) => (order.push("slow"), r));
    const b = pool
      .run("cheap", { who: "cheap" }, 10_000)
      .then((r) => (order.push("cheap"), r));
    await Promise.all([blocker, a, b]);
    expect(order).toEqual(["cheap", "slow"]);
  }, 40_000);

  test("test_M3_isolation_cost_fades_so_an_old_failure_stops_mattering", async () => {
    const pool = workPool();
    // Earn a heavy cost, then let it fade: with fake time, a minute later the
    // same caller must be treated like a new one again.
    const real = Date.now;
    try {
      for (let i = 0; i < 2; i++) {
        await pool.run("old", { ms: 300, who: "old" }, 10_000);
      }
      const now = real.call(Date);
      Date.now = () => now + 3 * 60 * 60_000; // three hours later
      const order: string[] = [];
      const blocker = pool.run("blocker", { ms: 200, who: "blocker" }, 10_000);
      const a = pool
        .run("old", { who: "old" }, 10_000)
        .then((r) => (order.push("old"), r));
      const b = pool
        .run("new", { who: "new" }, 10_000)
        .then((r) => (order.push("new"), r));
      await Promise.all([blocker, a, b]);
      // Equal priorities (both zero): the one that asked first goes first.
      expect(order).toEqual(["old", "new"]);
    } finally {
      Date.now = real;
    }
  }, 40_000);

  test("test_M3_isolation_a_newcomer_goes_before_callers_that_already_have_a_job_running", async () => {
    const pool = workPool(100, 60_000, 2);
    const order: string[] = [];
    // Two attacker accounts each have a job running; each also has one waiting.
    const running = ["a1", "a2"].map((who) =>
      pool.run(who, { ms: 2200, who }, 10_000),
    );
    await new Promise((r) => setTimeout(r, 150));
    const waitingAttackers = ["a1", "a2"].map((who) =>
      pool.run(who, { ms: 50, who }, 10_000).then((r) => (order.push(who), r)),
    );
    // A brand-new caller arrives after them and must still go first.
    const victim = pool
      .run("victim", { who: "victim" }, 10_000)
      .then((r) => (order.push("victim"), r));
    await Promise.all([...running, ...waitingAttackers, victim]);
    expect(order[0]).toBe("victim");
  }, 40_000);

  test("test_M3_isolation_a_job_that_expired_while_waiting_does_not_cost_its_owner", async () => {
    const pool = workPool(100, 700, 1);
    const order: string[] = [];
    const blocker = pool.run("blocker", { ms: 1500, who: "blocker" }, 10_000);
    // "known" waits out its time behind the blocker, which is not its fault.
    const first = await pool.run("known", { who: "known" }, 10_000);
    expect(first.kind).toBe("expired");
    // Its next job must rank like a newcomer's, not behind it.
    const again = pool
      .run("known", { who: "known" }, 10_000)
      .then((r) => (order.push("known"), r));
    const other = pool
      .run("stranger", { who: "stranger" }, 10_000)
      .then((r) => (order.push("stranger"), r));
    await Promise.all([blocker, again, other]);
    expect(order).toEqual(["known", "stranger"]);
  }, 30_000);

  test("test_M3_isolation_accounts_that_cost_the_same_do_not_throw_each_other_out", async () => {
    const pool = workPool(3, 20_000, 1);
    const blocker = pool.run("blocker", { ms: 1200, who: "blocker" }, 10_000);
    const first = [0, 1, 2].map((i) =>
      pool.run(`a${i}`, { who: `a${i}` }, 10_000),
    );
    await new Promise((r) => setTimeout(r, 100));
    // The queue is full of single-job callers that have cost nothing. A
    // newcomer who costs the same is turned away, and being turned away does
    // not let it (or anyone it would have thrown out) start a chain of evictions.
    const outcomes = await Promise.all(
      ["x", "y", "z"].map((who) =>
        pool.run(who, { who }, 10_000).then(
          (r) => r.kind,
          () => "refused",
        ),
      ),
    );
    expect(outcomes).toEqual(["refused", "refused", "refused"]);
    const kept = await Promise.all([blocker, ...first]);
    expect(kept.every((r) => r.kind === "ok")).toBe(true);
  }, 30_000);

  test("test_M3_isolation_a_newcomer_takes_a_place_from_a_caller_holding_several", async () => {
    const pool = workPool(4, 20_000, 1);
    const blocker = pool.run("blocker", { ms: 1200, who: "blocker" }, 10_000);
    // Two callers hold two places each and fill the queue.
    const crowd = [0, 0, 1, 1].map((i) =>
      pool.run(`crowd${i}`, { who: `crowd${i}` }, 10_000),
    );
    await new Promise((r) => setTimeout(r, 100));
    // A newcomer is not turned away: it takes the newest place of a caller
    // that holds more than one.
    const newcomer = await Promise.race([
      pool.run("newcomer", { who: "newcomer" }, 10_000).then(
        (r) => r.kind,
        () => "refused",
      ),
      new Promise((r) => setTimeout(() => r("pending"), 200)),
    ]);
    expect(newcomer).toBe("pending");
    const results = await Promise.all([blocker, ...crowd]);
    expect(results.filter((r) => r.kind === "expired")).toHaveLength(1);
  }, 30_000);

  test("test_M3_isolation_a_caller_that_timed_out_stays_evictable_for_a_long_while", async () => {
    const pool = workPool(2, 20_000, 1);
    const real = Date.now;
    try {
      // Two accounts each time out once (a slow job with a short limit).
      for (const who of ["c0", "c1"]) {
        const r = await pool.run(who, { ms: 5000, who }, 200);
        expect(r.kind).toBe("timeout");
      }
      const now = real.call(Date);
      Date.now = () => now + 10 * 60_000; // ten minutes later, flood still on
      const blocker = pool.run("blocker", { ms: 1500, who: "blocker" }, 10_000);
      await new Promise((r) => setTimeout(r, 100));
      const crowd = ["c0", "c1"].map((who) => pool.run(who, { who }, 10_000));
      await new Promise((r) => setTimeout(r, 50));
      // The queue is full; the newcomer must still get a place, taken from an
      // account that timed out ten minutes ago.
      const newcomer = await Promise.race([
        pool.run("newcomer", { who: "newcomer" }, 10_000).then(
          (r) => r.kind,
          () => "refused",
        ),
        new Promise((r) => setTimeout(() => r("pending"), 200)),
      ]);
      expect(newcomer).toBe("pending");
      await Promise.all([blocker, ...crowd]);
    } finally {
      Date.now = real;
    }
  }, 40_000);

  test("test_M3_isolation_one_light_penalty_changes_nothing_but_repeated_ones_do", async () => {
    const pool = workPool(100, 60_000, 1);
    const order: string[] = [];
    pool.penalize("once", 0.15);
    pool.penalize("often", 0.15);
    pool.penalize("often", 0.15);
    pool.penalize("often", 0.15);
    const blocker = pool.run("blocker", { ms: 400, who: "blocker" }, 10_000);
    // "often" asks first, then "once", then a stranger.
    const jobs = ["often", "once", "stranger"].map((who) =>
      pool.run(who, { who }, 10_000).then((r) => (order.push(who), r)),
    );
    await Promise.all([blocker, ...jobs]);
    // One light penalty is ignored (it ties with the stranger, and asked
    // before it); three add up to more than the ignore level and go last.
    expect(order).toEqual(["once", "stranger", "often"]);
  }, 30_000);
});
