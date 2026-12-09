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
    });
    const first = [pool.run("greedy", {}, 400), pool.run("greedy", {}, 400)];
    await expect(pool.run("greedy", {}, 400)).rejects.toBeInstanceOf(
      PoolBusyError,
    );
    // Another caller still gets in.
    const other = pool.run("polite", {}, 400);
    await Promise.all([...first, other]);
  }, 20_000);
});
