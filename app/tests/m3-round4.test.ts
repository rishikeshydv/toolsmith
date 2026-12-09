import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { executeRest } from "../src/server/execution/rest";
import { scrubText } from "../src/server/scrub";
import type { SecretPayload } from "../src/server/vault";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { restTool } from "./helpers";

/** Fixes after the fourth M3 verification: header leak, linear scrubbing, argument checks in a worker. */

let reply = {
  body: Buffer.alloc(0),
  headers: {} as Record<string, string>,
};
let server: http.Server;
let baseUrl = "";

beforeAll(async () => {
  server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", ...reply.headers });
    res.end(reply.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

async function call(
  secret: SecretPayload | null,
  text: string,
  headers: Record<string, string> = {},
) {
  reply = { body: Buffer.from(text), headers };
  const def = toolDefinitionSchema.parse(
    restTool(baseUrl, "/x", { authRef: secret ? "secret:k" : null }),
  );
  return executeRest(def, {}, secret, { allowPrivate: true });
}

const basic: SecretPayload = {
  type: "basic",
  username: "svc_report.er-01",
  password: "Pw.000~K9$x(Q)7!r*=:@Zt-",
};
const pair = Buffer.from(`${basic.username}:${basic.password}`).toString(
  "base64",
);

describe("M3-D3 the basic-auth header is scrubbed in every escaped form", () => {
  test.each([
    ["plain", (v: string) => v],
    ["percent", (v: string) => encodeURIComponent(v)],
    ["System.Text.Json", (v: string) => v.replace(/\+/g, "\\u002B")],
    ["Go html/template", (v: string) => v.replace(/\+/g, "&#43;")],
    ["Gson", (v: string) => v.replace(/=/g, "\\u003d")],
  ])("test_M3_D3_basic_pair_in_%s_form", async (_label, encode) => {
    expect(pair).toContain("+");
    const result = await call(basic, `Authorization: Basic ${encode(pair)}`);
    expect(result.body).not.toContain("c3ZjX3Jl");
    expect(result.body).toContain("[redacted]");
  });
});

describe("M3-D3 scrubbing is linear and complete", () => {
  test("test_M3_D3_a_repetitive_credential_in_a_repetitive_body_is_fast", () => {
    const token = "A".repeat(4096);
    const body = `${"A".repeat(4095)}#`.repeat(256);
    const started = Date.now();
    const out = scrubText(body, [token], "[redacted]");
    expect(Date.now() - started).toBeLessThan(1500);
    expect(out).toBe(body);
  });

  test("test_M3_D3_response_header_names_are_scrubbed", async () => {
    const secret: SecretPayload = {
      type: "apiKey",
      name: "X-Key",
      in: "header",
      value: "AKIAZ7Q2Kx9vLmN4pR8sT1uW",
    };
    const result = await call(secret, "ok", {
      "x-akiaz7q2kx9vlmn4pr8st1uw": "1",
    });
    expect(Object.keys(result.headers).join(" ")).not.toMatch(/akiaz7q2/i);
  });

  test("test_M3_D3_long_runs_of_zeros_are_not_decoded_into_an_escape", () => {
    const key = "wJalrXUtnFEMI/K7MDENG+bPxRfiCY";
    const text = `${key.slice(0, -1)}%${"0".repeat(300_000)}${"29"}`;
    expect(scrubText(text, [key], "X")).toContain(key.slice(0, 10));
  });
});

describe("M3 executor safety: checks run in a worker with a time limit", () => {
  const withSchema = (inputSchema: Record<string, unknown>) =>
    toolDefinitionSchema.parse({ ...restTool(baseUrl, "/x"), inputSchema });

  test("test_M3_executor_an_exponential_ref_fan_out_is_stopped_and_the_app_stays_responsive", async () => {
    const defs: Record<string, unknown> = { l0: { type: "string" } };
    for (let i = 1; i <= 40; i++) {
      defs[`l${i}`] = {
        allOf: [{ $ref: `#/$defs/l${i - 1}` }, { $ref: `#/$defs/l${i - 1}` }],
      };
    }
    const def = withSchema({
      type: "object",
      $defs: defs,
      properties: { s: { $ref: "#/$defs/l40" } },
    });
    let worstLag = 0;
    let last = Date.now();
    const ticker = setInterval(() => {
      const now = Date.now();
      worstLag = Math.max(worstLag, now - last - 20);
      last = now;
    }, 20);
    const started = Date.now();
    await expect(executeRest(def, { s: "x" }, null)).rejects.toMatchObject({
      status: 400,
      code: "validation_timeout",
    });
    clearInterval(ticker);
    expect(Date.now() - started).toBeLessThan(6000);
    expect(worstLag).toBeLessThan(500);
  }, 15_000);

  test("test_M3_executor_many_patterns_times_many_keys_is_stopped", async () => {
    const patternProperties: Record<string, unknown> = {};
    for (let i = 0; i < 3000; i++) {
      patternProperties[`^k${i}x[a-z]*$`] = { type: "string" };
    }
    const def = withSchema({
      type: "object",
      properties: {
        m: { type: "object", patternProperties },
      },
    });
    const m: Record<string, string> = {};
    for (let i = 0; i < 60_000; i++) m[`key${i}`] = "v";
    const started = Date.now();
    await expect(
      executeRest(def, { m }, null, { allowPrivate: true }),
    ).rejects.toMatchObject({ status: 400 });
    expect(Date.now() - started).toBeLessThan(8000);
  }, 20_000);

  test("test_M3_executor_checks_still_work_after_a_stopped_check", async () => {
    const def = withSchema({
      type: "object",
      properties: { n: { type: "integer" } },
      required: ["n"],
    });
    await expect(executeRest(def, {}, null)).rejects.toMatchObject({
      code: "invalid_arguments",
    });
    reply = { body: Buffer.from("fine"), headers: {} };
    const ok = await executeRest(
      toolDefinitionSchema.parse({
        ...restTool(baseUrl, "/x"),
        inputSchema: def.inputSchema,
      }),
      { n: 1 },
      null,
      { allowPrivate: true },
    );
    expect(ok.body).toBe("fine");
  });
});
