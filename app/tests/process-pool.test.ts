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
});
