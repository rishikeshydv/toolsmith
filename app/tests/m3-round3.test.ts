import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { executeRest, validateArguments } from "../src/server/execution/rest";
import { AppError } from "../src/server/errors";
import type { SecretPayload } from "../src/server/vault";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { restTool } from "./helpers";

/** Fixes after the third M3 verification: more library encodings, uniqueItems, deep definitions. */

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

const KEY = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYgk6yat8f=";
const apiKey: SecretPayload = {
  type: "apiKey",
  name: "X-Key",
  in: "header",
  value: KEY,
};

async function echoed(secret: SecretPayload, text: string) {
  reply = Buffer.from(text);
  const def = toolDefinitionSchema.parse(
    restTool(baseUrl, "/x", { authRef: "secret:k" }),
  );
  return (await executeRest(def, {}, secret, { allowPrivate: true })).body;
}

describe("M3-D3 encodings that common libraries use by default", () => {
  test.each([
    ["Gson", "wJalrXUtnFEMI/K7MDENG+bPxRfiCYgk6yat8f\\u003d"],
    ["System.Text.Json", "wJalrXUtnFEMI/K7MDENG\\u002BbPxRfiCYgk6yat8f="],
    ["Go PathEscape", "wJalrXUtnFEMI%2FK7MDENG+bPxRfiCYgk6yat8f="],
    ["Go html/template", "wJalrXUtnFEMI/K7MDENG&#43;bPxRfiCYgk6yat8f="],
    [
      "entities in hex",
      "wJalrXUtnFEMI&#x2f;K7MDENG&#x2b;bPxRfiCYgk6yat8f&#x3d;",
    ],
    [
      "named entities",
      "wJalrXUtnFEMI&sol;K7MDENG&plus;bPxRfiCYgk6yat8f&equals;",
    ],
    [
      "all percent-encoded, lower case",
      "%77JalrXUtnFEMI%2fK7MDENG%2bbPxRfiCYgk6yat8f%3d",
    ],
    ["PHP JSON", "wJalrXUtnFEMI\\/K7MDENG+bPxRfiCYgk6yat8f="],
  ])("test_M3_D3_%s_form_is_scrubbed", async (_label, text) => {
    const body = await echoed(apiKey, `key=${text}!`);
    expect(body).not.toMatch(/FEMI|K7MDENG|bPxRfi|yat8f/);
    expect(body).toContain("[redacted]");
  });

  test("test_M3_D3_a_jwt_and_a_stripe_style_username_in_rust_style_encoding", async () => {
    const bearer: SecretPayload = {
      type: "bearer",
      token: "eyJhbGciOi.eyJzdWIiOi.s1g-_xAbCdEf",
    };
    const text = "eyJhbGciOi%2EeyJzdWIiOi%2Es1g%2D%5FxAbCdEf";
    expect(await echoed(bearer, text)).not.toContain("eyJ");
    const basic: SecretPayload = {
      type: "basic",
      username: "sk_live_51HabcdEF",
      password: "passw0rd-long",
    };
    expect(await echoed(basic, "sk%5Flive%5F51HabcdEF")).not.toContain("51H");
  });

  test("test_M3_D3_ordinary_text_is_left_alone", async () => {
    const body = await echoed(apiKey, "hello world 12345 /path?x=1");
    expect(body).toBe("hello world 12345 /path?x=1");
  });
});

describe("M3 executor safety, round 3", () => {
  test("test_M3_executor_a_very_long_array_with_unique_items_is_refused_quickly", async () => {
    const def = toolDefinitionSchema.parse({
      ...restTool(baseUrl, "/x"),
      inputSchema: {
        type: "object",
        properties: { a: { type: "array", uniqueItems: true } },
      },
    });
    const items = Array.from({ length: 110_000 }, (_, i) => [i]);
    const started = Date.now();
    let error: unknown;
    try {
      await validateArguments(def, { a: items });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(400);
    expect(Date.now() - started).toBeLessThan(500);
  });

  test("test_M3_executor_a_definition_nested_through_an_unknown_keyword_is_refused", () => {
    let nested: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 20_000; i++) nested = { "x-meta": nested };
    const parsed = toolDefinitionSchema.safeParse({
      ...restTool(baseUrl, "/x"),
      inputSchema: { type: "object", properties: { a: nested } },
    });
    expect(parsed.success).toBe(false);
  });

  test("test_M3_executor_a_definition_nested_through_examples_is_refused", () => {
    let nested: unknown[] = ["x"];
    for (let i = 0; i < 20_000; i++) nested = [nested];
    const parsed = toolDefinitionSchema.safeParse({
      ...restTool(baseUrl, "/x"),
      inputSchema: {
        type: "object",
        properties: { a: { type: "string", examples: nested } },
      },
    });
    expect(parsed.success).toBe(false);
  });
});
