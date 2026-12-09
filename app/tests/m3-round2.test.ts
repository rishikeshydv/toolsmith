import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { callTool } from "../src/server/execution/call";
import { executeRest, validateArguments } from "../src/server/execution/rest";
import { AppError } from "../src/server/errors";
import { secretPayloadSchema, type SecretPayload } from "../src/server/vault";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { makeEnv, restTool } from "./helpers";

/** Fixes for the second M3 verification: leaks, ReDoS, deep nesting. */

let reply: { body: Buffer; type: string } = {
  body: Buffer.alloc(0),
  type: "text/plain",
};
let server: http.Server;
let baseUrl = "";
let env: Awaited<ReturnType<typeof makeEnv>>;

beforeAll(async () => {
  env = await makeEnv();
  server = http.createServer((_req, res) => {
    res.setHeader("content-type", reply.type);
    res.end(reply.body);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}, 60_000);
afterAll(() => server.close());

const KEY = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYabcd/q=";

async function echoed(secret: SecretPayload, body: Buffer, type: string) {
  reply = { body, type };
  const def = toolDefinitionSchema.parse(
    restTool(baseUrl, "/x", { authRef: "secret:k" }),
  );
  const result = await executeRest(def, {}, secret, { allowPrivate: true });
  return result.body;
}

const apiKey: SecretPayload = {
  type: "apiKey",
  name: "X-Key",
  in: "header",
  value: KEY,
};

describe("M3-D3 more ways an upstream may repeat a credential", () => {
  test("test_M3_D3_php_json_escapes_slashes", async () => {
    const body = await echoed(
      apiKey,
      Buffer.from(JSON.stringify({ k: KEY }).replace(/\//g, "\\/")),
      "application/json",
    );
    expect(body).not.toContain("wJalr");
  });

  test("test_M3_D3_python_quote_keeps_slash_and_encodes_the_rest", async () => {
    const quoted = KEY.replace(/\+/g, "%2B").replace(/=/g, "%3D");
    const body = await echoed(apiKey, Buffer.from(quoted), "text/plain");
    expect(body).not.toContain("wJalr");
  });

  test("test_M3_D3_basic_auth_username_is_scrubbed", async () => {
    const secret: SecretPayload = {
      type: "basic",
      username: "sk_live_abcdef123456",
      password: "passw0rd-long",
    };
    const body = await echoed(
      secret,
      Buffer.from("user=sk_live_abcdef123456"),
      "text/plain",
    );
    expect(body).not.toContain("sk_live");
  });

  test("test_M3_D3_a_utf16_body_is_scrubbed", async () => {
    const text = Buffer.from(`key=${KEY}`, "utf16le");
    const declared = await echoed(apiKey, text, "text/plain; charset=utf-16le");
    expect(declared).not.toContain("wJalr");
    const bom = await echoed(
      apiKey,
      Buffer.concat([Buffer.from([0xff, 0xfe]), text]),
      "text/plain",
    );
    expect(bom).not.toContain("wJalr");
  });

  test.each([
    ["a quote", 'abcd1234"efgh'],
    ["an angle bracket", "abcd1234<efgh"],
    ["an ampersand", "abcd1234&efgh"],
    ["a backslash", "abcd1234\\efgh"],
    ["a non-ASCII letter", "abcd1234\u00e9efgh"],
  ])(
    "test_M3_D3_basic_auth_password_with_%s_is_refused",
    (_label, password) => {
      const parsed = secretPayloadSchema.safeParse({
        type: "basic",
        username: "tester",
        password,
      });
      expect(parsed.success).toBe(false);
    },
  );

  test("test_M3_D3_basic_auth_username_with_a_colon_or_odd_character_is_refused", () => {
    for (const username of ["a:b", 'a"b', "a b", "\u00e9a"]) {
      expect(
        secretPayloadSchema.safeParse({
          type: "basic",
          username,
          password: "passw0rd-long",
        }).success,
      ).toBe(false);
    }
  });
});

describe("M3 executor safety", () => {
  test("test_M3_executor_a_catastrophic_pattern_cannot_freeze_the_server", async () => {
    const def = toolDefinitionSchema.parse({
      ...restTool(baseUrl, "/x"),
      inputSchema: {
        type: "object",
        properties: { a: { type: "string", pattern: "^(a+)+$" } },
      },
    });
    const started = Date.now();
    try {
      await validateArguments(def, { a: `${"a".repeat(40)}!` });
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });

  test("test_M3_executor_deeply_nested_arguments_are_a_400", async () => {
    const a = await env.signUpWithWorkspace("deep");
    let nested: unknown = 1;
    for (let i = 0; i < 20_000; i++) nested = [nested];
    try {
      await callTool(
        env.db,
        a.caller,
        "00000000-0000-0000-0000-000000000000",
        { arguments: { a: nested } },
        { allowPrivate: true },
      );
      throw new Error("expected a rejection");
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).status).toBe(400);
    }
  });

  test("test_M3_executor_a_deeply_nested_definition_is_refused_not_a_crash", () => {
    let nested: Record<string, unknown> = { type: "string" };
    for (let i = 0; i < 20_000; i++) {
      nested = { type: "array", items: nested };
    }
    const parsed = toolDefinitionSchema.safeParse({
      ...restTool(baseUrl, "/x"),
      inputSchema: {
        type: "object",
        properties: { a: nested },
      },
    });
    expect(parsed.success).toBe(false);
  });
});
