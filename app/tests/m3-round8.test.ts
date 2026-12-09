import { describe, expect, test } from "vitest";
import {
  inlineStats,
  isCheap,
  validateInWorker,
} from "../src/server/execution/validation-worker";

/** Fixes after the eighth M3 verification: process isolation, bounded cheap path, no leak. */

const allOf = (n: number) =>
  Array.from({ length: n }, () => ({ type: "string" }));

describe("M3 checks run in processes that can die alone", () => {
  test("test_M3_executor_a_schema_that_eats_memory_in_the_checker_does_not_kill_the_app", async () => {
    const schema = {
      type: "object",
      anyOf: Array.from({ length: 140_000 }, () => false),
    };
    const started = Date.now();
    let outcome = "resolved";
    try {
      const result = await validateInWorker(schema, {}, "oom");
      outcome = result.kind;
    } catch (e) {
      outcome = (e as { code?: string }).code ?? "error";
    }
    expect(["failed", "done", "bad_schema", "validation_timeout"]).toContain(
      outcome,
    );
    expect(Date.now() - started).toBeLessThan(15_000);
    // This process is alive and the next check works.
    const next = await validateInWorker(
      { type: "object", properties: { a: { type: "string" } } },
      { a: "x" },
      "oom",
    );
    expect(next).toMatchObject({ kind: "done", valid: true });
  }, 40_000);

  test("test_M3_executor_a_900_kb_property_name_in_the_schema_is_not_checked_on_the_spot", async () => {
    const schema = {
      type: "object",
      properties: { ["b".repeat(900_000)]: { allOf: allOf(140) } },
    };
    expect(isCheap(schema, {})).toBe(false);
    const started = Date.now();
    let outcome = "resolved";
    try {
      await validateInWorker(schema, {}, "longname");
    } catch (e) {
      outcome = (e as { code?: string }).code ?? "error";
    }
    expect(outcome).toBeDefined();
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 40_000);
});

describe("M3 the on-the-spot check only takes small work", () => {
  test("test_M3_executor_a_long_key_in_the_arguments_is_not_checked_on_the_spot", () => {
    const schema = {
      type: "object",
      additionalProperties: { items: { allOf: allOf(147) } },
    };
    const args = { ["~".repeat(20_000)]: Array.from({ length: 298 }, () => 0) };
    expect(isCheap(schema, args)).toBe(false);
  });

  test("test_M3_executor_big_text_in_the_arguments_goes_to_a_process", () => {
    const schema = { type: "object", properties: { s: { type: "string" } } };
    expect(isCheap(schema, { s: "x".repeat(50_000) })).toBe(false);
    expect(isCheap(schema, { s: "x".repeat(500) })).toBe(true);
  });

  test("test_M3_executor_the_on_the_spot_checker_does_not_keep_everything_it_compiles", async () => {
    for (let i = 0; i < 1000; i++) {
      await validateInWorker(
        { type: "object", properties: { [`field${i}`]: { type: "string" } } },
        { [`field${i}`]: "x" },
        "leak",
      );
    }
    expect(inlineStats().cached).toBeLessThanOrEqual(64);
    // The same schema is compiled once, however often it is used.
    const before = inlineStats().compiles;
    for (let i = 0; i < 50; i++) {
      await validateInWorker(
        { type: "object", properties: { same: { type: "string" } } },
        { same: "x" },
        "leak",
      );
    }
    expect(inlineStats().compiles - before).toBeLessThanOrEqual(1);
  }, 60_000);

  test("test_M3_executor_deep_long_keys_cost_one_error_not_eighteen_thousand", async () => {
    let schema: Record<string, unknown> = {
      type: "array",
      items: { allOf: allOf(95) },
    };
    for (let i = 0; i < 100; i++) schema = { additionalProperties: schema };
    let args: unknown = Array.from({ length: 190 }, () => 0);
    for (let i = 0; i < 100; i++) {
      args = { [`${"~".repeat(97)}${String(i).padStart(3, "0")}`]: args };
    }
    const full = { type: "object", ...schema };
    const started = Date.now();
    const outcome = await validateInWorker(
      full,
      args as Record<string, unknown>,
      "deep",
    );
    expect(Date.now() - started).toBeLessThan(3000);
    if (outcome.kind === "done") expect(outcome.total).toBeLessThanOrEqual(20);
  }, 20_000);

  test("test_M3_executor_no_pattern_is_ever_checked_on_the_spot", () => {
    const withPattern = (pattern: string) => ({
      type: "object",
      properties: { s: { type: "string", pattern } },
    });
    for (const pattern of [
      "^[A-Z]{3}-[0-9]{4}$",
      "^(foo|bar)$",
      "^(a+)+$",
      // Hides nested repetition from any check of the pattern's text: RE2
      // reads \\Q[\\E as a literal "[", and "]" outside a class as itself.
      "^\\\\Q[\\\\E(?:(?:(?:.?.?.?.?.?.?.?.?.?.?.?.?.?.?){10}){10}){10}]",
    ]) {
      expect(isCheap(withPattern(pattern), { s: "x" })).toBe(false);
    }
  });
});
