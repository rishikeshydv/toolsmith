import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { executeRest } from "../src/server/execution/rest";
import { scrubAndCut, scrubText } from "../src/server/scrub";
import type { SecretPayload } from "../src/server/vault";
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
const bearer: SecretPayload = { type: "bearer", token: KEY };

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

  test("test_M3_executor_a_failed_compile_does_not_poison_another_users_schema", async () => {
    const id = "https://example.com/shared-schema";
    const broken = withSchema({
      $id: id,
      type: "object",
      properties: { a: { type: "string", pattern: "(?=a)b" } },
    });
    await expect(
      executeRest(broken, { a: "x" }, null, { owner: "a" }),
    ).rejects.toMatchObject({ code: "invalid_schema" });
    reply = Buffer.from("fine");
    const good = withSchema({
      $id: id,
      type: "object",
      properties: { a: { type: "string" } },
    });
    const result = await executeRest(good, { a: "x" }, null, {
      owner: "b",
      allowPrivate: true,
    });
    expect(result.body).toBe("fine");
  });
});
