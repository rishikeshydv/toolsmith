import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { executeRest } from "../src/server/execution/rest";
import { isCheap } from "../src/server/execution/validation-worker";
import { scrubAndCut, scrubText } from "../src/server/scrub";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { restTool } from "./helpers";

/** Fixes after the fifth M3 verification: repeated escaping, cut by original offsets, a fair and bounded checker. */

let reply = Buffer.alloc(0);
let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.setHeader("content-type", "text/plain");
    res.end(reply);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const KEY = "QK9x+bP/iCYk6yat8f=Zt4WmN2pLq";

describe("M3-D3 credentials escaped more than once", () => {
  test("test_M3_D3_a_login_redirect_that_carries_the_url_is_scrubbed", () => {
    const once = encodeURIComponent(KEY);
    const twice = encodeURIComponent(once);
    const text = `Location: /login?return_to=/api?mykey=${twice}&x=1`;
    const out = scrubText(text, [KEY], "[redacted]");
    expect(out).not.toMatch(/QK9x|yat8f|Zt4Wm/);
    expect(out).toContain("[redacted]");
  });

  test.each([
    ["System.Text.Json", (v: string) => v.replace(/\+/g, "\\u002B")],
    ["PHP", (v: string) => v.replace(/\//g, "\\/")],
    ["Gson", (v: string) => v.replace(/=/g, "\\u003d")],
  ])("test_M3_D3_json_inside_json_%s", (_label, escape) => {
    const inner = JSON.stringify({ key: escape(KEY) });
    const outer = JSON.stringify({ payload: inner });
    const out = scrubText(outer, [KEY], "[redacted]");
    expect(out).not.toMatch(/QK9x|yat8f|Zt4Wm/);
  });

  test("test_M3_D3_plain_text_is_left_alone", () => {
    expect(scrubText("hello world 12345", [KEY], "X")).toBe(
      "hello world 12345",
    );
  });
});

describe("M3-D3 the size cut is made on the original text", () => {
  test("test_M3_D3_a_credential_the_cut_would_split_is_removed_whole_in_any_escape", () => {
    const escaped = encodeURIComponent(KEY);
    const body = `${"x".repeat(100)}${escaped}${"y".repeat(50)}`;
    // The cut lands in the middle of the escaped credential.
    const out = scrubAndCut(body, [KEY], "[redacted]", 110, false);
    expect(out.truncated).toBe(true);
    expect(out.text).toBe("x".repeat(100));
  });

  test("test_M3_D3_the_end_of_text_that_was_read_only_in_part_is_cut_off", () => {
    const partial = encodeURIComponent(KEY).slice(0, 25);
    const body = `${"a".repeat(500)}${partial}`;
    const out = scrubAndCut(body, [KEY], "[redacted]", 500, true);
    expect(out.truncated).toBe(true);
    expect(out.text).toBe("a".repeat(500));
  });

  test("test_M3_D3_credentials_inside_the_limit_are_replaced_when_the_text_is_cut", () => {
    const body = `${KEY} ${"z".repeat(200)}`;
    const out = scrubAndCut(body, [KEY], "[redacted]", 100, false);
    expect(out.text.startsWith("[redacted] ")).toBe(true);
    expect(out.text).not.toContain("QK9x");
  });
});

describe("M3 executor safety: a bounded, fair checker", () => {
  const withSchema = (inputSchema: Record<string, unknown>) =>
    toolDefinitionSchema.parse({ ...restTool(baseUrl, "/x"), inputSchema });

  test("test_M3_executor_a_schema_with_hundreds_of_thousands_of_errors_gets_a_small_answer", async () => {
    const required = Array.from({ length: 40_000 }, (_, i) => `n${i}`);
    const def = withSchema({
      type: "object",
      properties: {
        a: { type: "array", items: { type: "object", required } },
      },
    });
    const started = Date.now();
    let error: unknown;
    try {
      await executeRest(def, { a: [{}, {}, {}] }, null, { owner: "big" });
    } catch (e) {
      error = e;
    }
    expect(error).toMatchObject({ status: 400 });
    expect(String((error as Error).message).length).toBeLessThan(10_000);
    expect(Date.now() - started).toBeLessThan(6000);
  }, 15_000);

  test("test_M3_executor_one_users_slow_checks_do_not_block_another_user", async () => {
    const defs: Record<string, unknown> = { l0: { type: "string" } };
    for (let i = 1; i <= 40; i++) {
      defs[`l${i}`] = {
        allOf: [{ $ref: `#/$defs/l${i - 1}` }, { $ref: `#/$defs/l${i - 1}` }],
      };
    }
    const slow = withSchema({
      type: "object",
      $defs: defs,
      properties: { s: { $ref: "#/$defs/l40" } },
    });
    const attacker = Array.from({ length: 8 }, () =>
      executeRest(slow, { s: "x" }, null, { owner: "attacker" }).then(
        () => "ok",
        (e: { code?: string }) => e.code ?? "error",
      ),
    );
    reply = Buffer.from("fine");
    const fast = withSchema({ type: "object", properties: {} });
    const started = Date.now();
    const result = await executeRest(fast, {}, null, {
      owner: "bystander",
      allowPrivate: true,
    });
    expect(result.body).toBe("fine");
    // Waits for at most one round of slow checks, not for the whole flood.
    expect(Date.now() - started).toBeLessThan(5000);
    const outcomes = await Promise.all(attacker);
    expect(outcomes).toContain("busy");
    expect(outcomes).toContain("validation_timeout");
  }, 30_000);

  test("test_M3_executor_a_schema_with_an_identifier_is_refused_at_save", () => {
    for (const schema of [
      { $id: "https://example.com/shared", type: "object" },
      {
        type: "object",
        properties: { a: { $anchor: "x", type: "string" } },
      },
      { type: "object", $defs: { d: { $id: "https://example.com/d" } } },
    ]) {
      const parsed = toolDefinitionSchema.safeParse({
        ...restTool(baseUrl, "/x"),
        inputSchema: schema,
      });
      expect(parsed.success).toBe(false);
    }
  });

  test("test_M3_executor_ordinary_parallel_calls_from_one_user_never_get_busy", async () => {
    reply = Buffer.from("fine");
    const def = withSchema({
      type: "object",
      properties: { n: { type: "integer" }, s: { type: "string" } },
      required: ["n"],
    });
    const results = await Promise.allSettled(
      Array.from({ length: 30 }, (_, i) =>
        executeRest(def, { n: i, s: "x" }, null, {
          owner: "one-user",
          allowPrivate: true,
        }),
      ),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
  });
});

describe("M3-D3 the scrubber's cost does not depend on the body", () => {
  test("test_M3_D3_a_million_overlapping_matches_cost_little_memory_and_time", () => {
    const needle = "AAAAAAAA";
    const body = `%25252541${"A".repeat(1_000_000)}`;
    const before = process.memoryUsage().heapUsed;
    const started = Date.now();
    const out = scrubText(body, [needle], "[redacted]");
    expect(Date.now() - started).toBeLessThan(1500);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(150_000_000);
    expect(out.endsWith("[redacted]")).toBe(true);
  });

  test("test_M3_D3_a_utf16_body_read_in_part_loses_its_tail", () => {
    const partial = KEY.slice(0, 20);
    const text = `${"a".repeat(1000)}${partial}`;
    // Decoded text; the last 300 characters stand for the unread margin.
    const out = scrubAndCut(text, [KEY], "[redacted]", 1_000_000, true, 300);
    expect(out.text.length).toBeLessThanOrEqual(text.length - 300);
    expect(out.text).not.toContain("QK9x");
  });
});

describe("M3 the on-the-spot check only takes small work", () => {
  test("test_M3_executor_a_typical_tool_schema_is_checked_on_the_spot", () => {
    const schema = {
      type: "object",
      properties: {
        id: { type: "string", description: "The id.", pattern: "^[a-z0-9-]+$" },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["id"],
    };
    expect(isCheap(schema, { id: "abc", limit: 5, tags: ["a", "b"] })).toBe(
      true,
    );
  });

  test("test_M3_executor_big_data_or_big_schemas_go_to_the_workers", () => {
    const nested = {
      type: "object",
      properties: {
        a: {
          type: "array",
          items: {
            items: {
              allOf: Array.from({ length: 60 }, () => ({ type: "string" })),
            },
          },
        },
      },
    };
    const zeros = { a: [Array.from({ length: 100_000 }, () => 0)] };
    expect(isCheap(nested, zeros)).toBe(false);
    const manyFalse = {
      type: "object",
      anyOf: Array.from({ length: 1000 }, () => false),
    };
    expect(isCheap(manyFalse, {})).toBe(false);
    const longPattern = {
      type: "object",
      properties: { a: { type: "string", pattern: "a".repeat(500) } },
    };
    expect(isCheap(longPattern, { a: "x" })).toBe(false);
    const pattern = {
      type: "object",
      properties: { a: { type: "string", pattern: "^a+$" } },
    };
    expect(isCheap(pattern, { a: "a".repeat(20_000) })).toBe(false);
  });

  test("test_M3_executor_one_megabyte_of_zeros_against_a_nested_schema_does_not_crash", async () => {
    const def = toolDefinitionSchema.parse({
      ...restTool(baseUrl, "/x"),
      inputSchema: {
        type: "object",
        properties: {
          a: {
            type: "array",
            items: {
              type: "array",
              items: {
                allOf: Array.from({ length: 60 }, () => ({ type: "string" })),
              },
            },
          },
        },
      },
    });
    const zeros = { a: [Array.from({ length: 200_000 }, () => 0)] };
    const started = Date.now();
    let outcome = "resolved";
    try {
      await executeRest(def, zeros, null, {
        owner: "zeros",
        allowPrivate: true,
      });
    } catch (e) {
      outcome = (e as { code?: string }).code ?? "error";
    }
    expect([
      "resolved",
      "invalid_arguments",
      "validation_failed",
      "validation_timeout",
      "arguments_array_too_long",
    ]).toContain(outcome);
    expect(Date.now() - started).toBeLessThan(10_000);
    // The server is still alive and checks still work.
    reply = Buffer.from("fine");
    const again = await executeRest(
      toolDefinitionSchema.parse(restTool(baseUrl, "/x")),
      {},
      null,
      { owner: "zeros", allowPrivate: true },
    );
    expect(again.body).toBe("fine");
  }, 30_000);
});
