import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { callTool } from "../src/server/execution/call";
import { executeRest, validateArguments } from "../src/server/execution/rest";
import { AppError } from "../src/server/errors";
import { schema } from "../src/server/db";
import { createSecret, resolveSecret } from "../src/server/secrets-service";
import { createServer, createTool } from "../src/server/services";
import { sensitiveStrings } from "../src/server/vault";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { makeEnv, restTool, startUpstream } from "./helpers";

let env: Awaited<ReturnType<typeof makeEnv>>;
let upstream: Awaited<ReturnType<typeof startUpstream>>;
beforeAll(async () => {
  env = await makeEnv();
  upstream = await startUpstream();
}, 60_000);
afterAll(() => upstream.close());

const local = { allowPrivate: true };

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error("expected a rejection");
}

async function setup(label: string) {
  const user = await env.signUpWithWorkspace(label);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: "S",
  });
  return { ...user, server };
}

/** Every form a leak could take; none may appear in a call result. */
function leaked(
  result: unknown,
  secret: Parameters<typeof sensitiveStrings>[0],
) {
  const text = JSON.stringify(result);
  return sensitiveStrings(secret).filter((form) => {
    // The result is JSON, so also look for the form as JSON would write it.
    return (
      text.includes(form) || text.includes(JSON.stringify(form).slice(1, -1))
    );
  });
}

describe("M3-D3 a credential never leaks, in any form an upstream might echo", () => {
  const cases = [
    {
      label: "a query key with characters the two URL encoders disagree on",
      secret: {
        type: "apiKey",
        name: "vkey",
        in: "query",
        value: "ZQXKEY-q!~()*+/=:@$-tail",
      },
    },
    {
      label: "a header key with the symbols that percent-encoders rewrite",
      secret: {
        type: "apiKey",
        name: "X-Vkey",
        in: "header",
        value: "ZQXKEY-h+/=:@$!()*-tail",
      },
    },
    {
      label: "a bearer token with symbols",
      secret: { type: "bearer", token: "ZQXKEY-b+/=:@!$()-tail" },
    },
    {
      label: "a basic-auth password with symbols",
      secret: {
        type: "basic",
        username: "tester",
        password: "ZQXKEY-p!~()*+/=:@$-tail",
      },
    },
  ] as const;

  test.each(cases)(
    "test_M3_D3_echo_does_not_leak: $label",
    async ({ secret }) => {
      const a = await setup("echo");
      await createSecret(env.db, a.caller, a.workspaceId, {
        name: "k",
        secret,
      });
      const tool = await createTool(
        env.db,
        a.caller,
        a.server.id,
        restTool(upstream.baseUrl, "/echo", { authRef: "secret:k" }),
      );
      const result = await callTool(env.db, a.caller, tool.id, {}, local);
      expect(result.status).toBe(200);
      expect(leaked(result, secret)).toEqual([]);
      // The value's distinctive part must not survive in any encoding either.
      expect(JSON.stringify(result)).not.toContain("ZQXKEY");
      expect(result.body).toContain("[redacted]");
    },
  );

  test("test_M3_D3_a_credential_across_the_size_limit_does_not_leak_a_prefix", async () => {
    const a = await setup("boundary");
    const secret = {
      type: "apiKey",
      name: "vkey",
      in: "query",
      value: "ZQXKEY-boundary-0123456789",
    } as const;
    await createSecret(env.db, a.caller, a.workspaceId, { name: "k", secret });
    const tool = await createTool(env.db, a.caller, a.server.id, {
      ...restTool(upstream.baseUrl, "/boundary", { authRef: "secret:k" }),
      inputSchema: { type: "object", properties: { cut: { type: "integer" } } },
      source: {
        kind: "rest",
        method: "get",
        path: "/boundary",
        serverUrl: upstream.baseUrl,
        parameters: [{ name: "cut", in: "query" }],
        bodyProperty: null,
        bodyContentType: null,
      },
    });
    // Slide the credential across the 1 MB cut one byte at a time.
    for (let cut = 1; cut <= 60; cut += 1) {
      const result = await callTool(
        env.db,
        a.caller,
        tool.id,
        { arguments: { cut } },
        local,
      );
      expect(result.body, `cut=${cut}`).not.toMatch(/ZQX|KEY-b|boundary-0/);
      expect(result.body.length).toBeLessThanOrEqual(1024 * 1024);
    }
  });

  test.each([
    ["a double quote", 'abcd1234"efgh'],
    ["a single quote", "abcd1234'efgh"],
    ["a backslash", "abcd1234\\efgh"],
    ["an angle bracket", "abcd1234<efgh"],
    ["an ampersand", "abcd1234&efgh"],
    ["a semicolon", "abcd1234;efgh"],
    ["a percent sign", "abcd1234%efgh"],
    ["a hash", "abcd1234#efgh"],
    ["a question mark", "abcd1234?efgh"],
    ["a space", "abcd1234 efgh"],
  ])(
    "test_M3_D3_keys_and_tokens_with_%s_are_refused_at_save",
    async (_label, value) => {
      const a = await setup("chars");
      for (const secret of [
        { type: "apiKey", name: "X-Key", in: "header", value },
        { type: "apiKey", name: "key", in: "query", value },
        { type: "bearer", token: value },
      ]) {
        const err = await failure(
          createSecret(env.db, a.caller, a.workspaceId, { name: "k", secret }),
        );
        expect(err.status).toBe(400);
        expect(err.message).toContain("may contain only");
        expect(err.message).not.toContain(value);
      }
    },
  );

  test("test_M3_D3_every_form_is_in_the_scrub_list", () => {
    const value = "abc!~'()*+/=\"\\<&>-end";
    const forms = sensitiveStrings({
      type: "apiKey",
      name: "k",
      in: "header",
      value,
    });
    expect(forms).toContain(value);
    expect(forms).toContain(encodeURIComponent(value));
    expect(forms).toContain(
      new URLSearchParams({ k: value }).toString().slice(2),
    );
    expect(forms).toContain(JSON.stringify(value).slice(1, -1));
    expect(forms).toContain(Buffer.from(value).toString("base64"));
    expect(forms).toContain(Buffer.from(value).toString("base64url"));
  });

  test("test_M3_D3_a_damaged_stored_secret_is_a_clear_error_that_does_not_show_it", async () => {
    const a = await setup("damaged");
    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "k",
      secret: { type: "bearer", token: "ZQXKEY-damaged-token-1" },
    });
    const { eq, and } = await import("drizzle-orm");
    await env.db
      .update(schema.secrets)
      .set({ tag: Buffer.alloc(16).toString("base64") })
      .where(
        and(
          eq(schema.secrets.workspaceId, a.workspaceId),
          eq(schema.secrets.name, "k"),
        ),
      );
    const err = await failure(resolveSecret(env.db, a.workspaceId, "secret:k"));
    expect(err.status).toBe(500);
    expect(err.code).toBe("secret_unreadable");
    expect(JSON.stringify(err)).not.toContain("ZQXKEY");
  });
});

describe("M3-D3 randomised: no credential survives an echoing upstream", () => {
  test("test_M3_D3_fuzz_random_credentials_never_come_back", async () => {
    // A small seeded random generator, so a failure can be reproduced.
    let seed = 20261209;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const alphabet =
      "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=:@!$*()-";
    const randomKey = () =>
      "ZQX" +
      Array.from(
        { length: 6 + Math.floor(random() * 30) },
        () => alphabet[Math.floor(random() * alphabet.length)],
      ).join("");

    const a = await setup("fuzzkeys");
    const kinds = ["header", "query", "bearer", "basic"] as const;
    const secretFor = (kind: (typeof kinds)[number]) => {
      const key = randomKey();
      if (kind === "header")
        return {
          type: "apiKey",
          name: "X-Fuzz",
          in: "header",
          value: key,
        } as const;
      if (kind === "query")
        return {
          type: "apiKey",
          name: "fuzz",
          in: "query",
          value: key,
        } as const;
      if (kind === "bearer") return { type: "bearer", token: key } as const;
      return { type: "basic", username: "user", password: key } as const;
    };

    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "k",
      secret: secretFor("header"),
    });
    const { rotateSecret } = await import("../src/server/secrets-service");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      restTool(upstream.baseUrl, "/echo", { authRef: "secret:k" }),
    );
    for (let i = 0; i < 160; i += 1) {
      const secret = secretFor(kinds[i % kinds.length]!);
      await rotateSecret(env.db, a.caller, a.workspaceId, "k", { secret });
      const result = await callTool(env.db, a.caller, tool.id, {}, local);
      expect(result.status).toBe(200);
      expect(
        JSON.stringify(result),
        `iteration ${i} (${secret.type})`,
      ).not.toContain("ZQX");
    }
  });
});

describe("M3 executor hardening", () => {
  const def = (over: Record<string, unknown>) =>
    toolDefinitionSchema.parse(restTool(upstream.baseUrl, "/echo", over));

  test("test_M3_a_schema_that_declares_2020_12_saves_and_calls_cleanly", async () => {
    const a = await setup("dialect");
    const tool = await createTool(env.db, a.caller, a.server.id, {
      ...restTool(upstream.baseUrl, "/echo"),
      inputSchema: {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        type: "object",
        properties: { n: { type: "integer" } },
      },
    });
    const result = await callTool(
      env.db,
      a.caller,
      tool.id,
      { arguments: {} },
      local,
    );
    expect(result.status).toBe(200);
  });

  test.each([
    [
      "an older dialect",
      {
        $schema: "http://json-schema.org/draft-07/schema#",
        type: "object",
        properties: {},
      },
    ],
    [
      "a remote $ref",
      {
        type: "object",
        properties: { a: { $ref: "https://example.com/x.json" } },
      },
    ],
    [
      "a dangling $ref",
      { type: "object", properties: { a: { $ref: "#/$defs/missing" } } },
    ],
    [
      "a $ref to an inherited name",
      { type: "object", properties: { a: { $ref: "#/constructor" } } },
    ],
    [
      "a malformed pointer",
      { type: "object", properties: { a: { $ref: "#/%E0%A4%A" } } },
    ],
  ])(
    "test_M3_a_schema_with_%s_is_refused_when_saved_not_at_call_time",
    async (_label, inputSchema) => {
      const a = await setup("badschema");
      const err = await failure(
        createTool(env.db, a.caller, a.server.id, {
          ...restTool(upstream.baseUrl, "/echo"),
          inputSchema,
        }),
      );
      expect(err.status).toBe(400);
      expect(err.code).toBe("invalid_input");
    },
  );

  test("test_M3_a_valid_local_ref_works", async () => {
    const a = await setup("localref");
    const tool = await createTool(env.db, a.caller, a.server.id, {
      ...restTool(upstream.baseUrl, "/echo"),
      inputSchema: {
        type: "object",
        $defs: { id: { type: "string" } },
        properties: { a: { $ref: "#/$defs/id" } },
      },
    });
    expect(
      (
        await callTool(
          env.db,
          a.caller,
          tool.id,
          { arguments: { a: "x" } },
          local,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await failure(
          callTool(env.db, a.caller, tool.id, { arguments: { a: 5 } }, local),
        )
      ).code,
    ).toBe("invalid_arguments");
  });

  test("test_M3_an_unusable_schema_that_slipped_in_is_a_400_not_a_500", async () => {
    // Built without the save-time check, as old data might be.
    const broken = {
      ...def({}),
      inputSchema: { type: "object", properties: { a: { $ref: "#/nowhere" } } },
    };
    try {
      await validateArguments(broken, {});
      throw new Error("expected an error");
    } catch (e) {
      expect(e).toBeInstanceOf(AppError);
      expect((e as AppError).status).toBe(400);
      expect((e as AppError).code).toBe("invalid_schema");
    }
  });

  test.each([[".."], ["."]])(
    "test_M3_a_path_value_of_%s_cannot_leave_the_tools_path",
    async (value) => {
      const a = await setup("dots");
      const tool = await createTool(env.db, a.caller, a.server.id, {
        ...restTool(upstream.baseUrl, "/items/{id}", { name: "get_item" }),
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
          required: ["id"],
        },
        source: {
          kind: "rest",
          method: "get",
          path: "/items/{id}",
          serverUrl: upstream.baseUrl,
          parameters: [{ name: "id", in: "path" }],
          bodyProperty: null,
          bodyContentType: null,
        },
      });
      // Encoding cannot make these safe (a URL parser reads %2E%2E as "go up"),
      // so they are refused before any request is made.
      const err = await failure(
        callTool(
          env.db,
          a.caller,
          tool.id,
          { arguments: { id: value } },
          local,
        ),
      );
      expect(err.status).toBe(400);
      expect(err.code).toBe("invalid_arguments");
      // Values that merely contain dots, or look encoded, stay inside the segment.
      for (const fine of ["...", "a..b", "%2e%2e", "..%2f..", "../admin"]) {
        const ok = await callTool(
          env.db,
          a.caller,
          tool.id,
          { arguments: { id: fine } },
          local,
        );
        expect(JSON.parse(ok.body).id, fine).toBe(fine);
        expect(
          new URL(ok.requestUrl).pathname.startsWith("/items/"),
          fine,
        ).toBe(true);
      }
    },
  );

  test("test_M3_trace_and_get_with_a_body_are_refused_clearly", async () => {
    const trace = await failure(
      executeRest(
        toolDefinitionSchema.parse({
          ...restTool(upstream.baseUrl, "/echo"),
          source: {
            ...restTool(upstream.baseUrl, "/echo").source,
            method: "trace",
          },
        }),
        {},
        null,
        local,
      ),
    );
    expect(trace.code).toBe("unsupported_method");
    const withBody = toolDefinitionSchema.parse({
      ...restTool(upstream.baseUrl, "/echo"),
      inputSchema: { type: "object", properties: { body: { type: "object" } } },
      source: {
        ...restTool(upstream.baseUrl, "/echo").source,
        bodyProperty: "body",
        bodyContentType: "application/json",
      },
    });
    const err = await failure(
      executeRest(withBody, { body: { a: 1 } }, null, local),
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_request");
  });

  test.each([
    ["a line break", "text/plain\r\nX-Evil: 1"],
    ["a space", "text plain"],
    ["no slash", "json"],
  ])(
    "test_M3_a_body_content_type_with_%s_is_refused_when_saved",
    async (_label, contentType) => {
      const a = await setup("ctype");
      const err = await failure(
        createTool(env.db, a.caller, a.server.id, {
          ...restTool(upstream.baseUrl, "/echo"),
          source: {
            ...restTool(upstream.baseUrl, "/echo").source,
            bodyProperty: "b",
            bodyContentType: contentType,
          },
          inputSchema: {
            type: "object",
            properties: { b: { type: "string" } },
          },
        }),
      );
      expect(err.status).toBe(400);
    },
  );

  test("test_M3_wildcard_media_types_from_real_specs_are_still_accepted", () => {
    for (const type of [
      "application/json",
      "*/*",
      "application/*+json",
      "multipart/form-data",
      "text/plain; charset=utf-8",
    ]) {
      const parsed = toolDefinitionSchema.safeParse({
        ...restTool(upstream.baseUrl, "/echo"),
        source: {
          ...restTool(upstream.baseUrl, "/echo").source,
          bodyProperty: "b",
          bodyContentType: type,
        },
        inputSchema: { type: "object", properties: { b: { type: "string" } } },
      });
      expect(parsed.success, type).toBe(true);
    }
  });

  test.each([
    ["IPv4-compatible", "http://[::7f00:1]"],
    ["NAT64", "http://[64:ff9b::7f00:1]"],
    ["6to4", "http://[2002:7f00:1::]"],
    ["Teredo", "http://[2001:0:7f00:1::]"],
  ])(
    "test_M3_blocks_%s_ipv6_forms_of_internal_addresses",
    async (_label, base) => {
      const err = await failure(
        executeRest(
          def({ source: { ...restTool(base, "/x").source } }),
          {},
          null,
          { allowPrivate: false },
        ),
      );
      expect(err.code).toBe("blocked_address");
    },
  );

  test("test_M3_oversized_arguments_and_definitions_are_refused", async () => {
    const a = await setup("big");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      restTool(upstream.baseUrl, "/echo"),
    );
    const huge = { arguments: { blob: "x".repeat(1024 * 1024 + 10) } };
    expect(
      (await failure(callTool(env.db, a.caller, tool.id, huge, local))).status,
    ).toBe(413);
    const big = await failure(
      createTool(env.db, a.caller, a.server.id, {
        ...restTool(upstream.baseUrl, "/echo", { name: "big_tool" }),
        description: "A big tool definition for the size test.",
        inputSchema: {
          type: "object",
          properties: {
            p: { type: "string", description: "x".repeat(600 * 1024) },
          },
        },
      }),
    );
    expect(big.status).toBe(400);
    expect(big.message).toContain("512 KB");
  });
});
