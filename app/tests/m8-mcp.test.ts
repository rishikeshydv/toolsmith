import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { AppError } from "../src/server/errors";
import { callTool } from "../src/server/execution/call";
import { importFromUpstream } from "../src/server/mcp-service";
import { createSecret } from "../src/server/secrets-service";
import { createServer, listTools } from "../src/server/services";
import { SAMPLE_TOOLS, startMcpUpstream } from "./helpers-mcp";
import { makeEnv } from "./helpers";

// The seam: import an upstream and call its tools, as service functions,
// against a stand-in MCP server started by the test. Local addresses are
// allowed only where a test says so.

let env: Awaited<ReturnType<typeof makeEnv>>;
let upstream: Awaited<ReturnType<typeof startMcpUpstream>>;
const local = { allowPrivate: true };

beforeAll(async () => {
  env = await makeEnv();
  upstream = await startMcpUpstream({ tools: SAMPLE_TOOLS });
}, 60_000);

afterAll(async () => {
  await upstream.close();
});

async function newServer(label: string) {
  const user = await env.signUpWithWorkspace(label);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: "Upstream",
  });
  return { ...user, server };
}

describe("M8-T1 import an MCP server's tools and call one", () => {
  test("test_M8_T1_every_tool_of_the_upstream_is_imported_as_it_is_listed", async () => {
    const c = await newServer("m8-t1-a");
    const report = await importFromUpstream(
      env.db,
      c.caller,
      c.server.id,
      { url: upstream.url },
      local,
    );
    expect(report.created.map((t) => t.name)).toEqual(["add", "echo"]);
    const tools = await listTools(env.db, c.caller, c.server.id);
    const add = tools.find((t) => t.definition.name === "add")!.definition;
    expect(add.executionType).toBe("mcp");
    expect(add.description).toBe("Adds two numbers.");
    expect(add.inputSchema).toEqual(SAMPLE_TOOLS[0]!.inputSchema);
    expect(add.source).toEqual({
      kind: "mcp",
      upstreamUrl: upstream.url,
      upstreamTool: "add",
    });
    expect(add.authRef).toBeNull();
  });

  test("test_M8_T1_a_call_is_forwarded_and_the_reply_comes_back", async () => {
    const c = await newServer("m8-t1-b");
    await importFromUpstream(
      env.db,
      c.caller,
      c.server.id,
      { url: upstream.url },
      local,
    );
    const [add] = (await listTools(env.db, c.caller, c.server.id)).filter(
      (t) => t.definition.name === "add",
    );
    const before = upstream.seen.length;
    const result = await callTool(
      env.db,
      c.caller,
      add!.id,
      { arguments: { a: 2, b: 3 } },
      local,
    );
    expect(result.kind).toBe("mcp");
    expect(result.ok).toBe(true);
    expect(result.body).toBe('called add {"a":2,"b":3}');
    expect(result.method).toBe("MCP");
    expect(upstream.methods().slice(before)).toContain("tools/call");
  });

  test("test_M8_T1_the_arguments_are_checked_before_anything_is_sent", async () => {
    const c = await newServer("m8-t1-c");
    await importFromUpstream(
      env.db,
      c.caller,
      c.server.id,
      { url: upstream.url },
      local,
    );
    const [add] = (await listTools(env.db, c.caller, c.server.id)).filter(
      (t) => t.definition.name === "add",
    );
    const before = upstream.seen.length;
    const error = await callTool(
      env.db,
      c.caller,
      add!.id,
      { arguments: { a: 1 } },
      local,
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).status).toBe(400);
    expect(upstream.seen.length).toBe(before);
  });

  test("test_M8_T1_the_upstreams_own_error_comes_back_as_an_error_result", async () => {
    const failing = await startMcpUpstream({
      tools: SAMPLE_TOOLS,
      call: () => ({
        content: [{ type: "text", text: "the quota is used up" }],
        isError: true,
      }),
    });
    try {
      const c = await newServer("m8-t1-d");
      await importFromUpstream(
        env.db,
        c.caller,
        c.server.id,
        { url: failing.url },
        local,
      );
      const [echo] = (await listTools(env.db, c.caller, c.server.id)).filter(
        (t) => t.definition.name === "echo",
      );
      const result = await callTool(
        env.db,
        c.caller,
        echo!.id,
        { arguments: { message: "hi" } },
        local,
      );
      expect(result.ok).toBe(false);
      expect(result.body).toBe("the quota is used up");
    } finally {
      await failing.close();
    }
  });

  test("test_M8_T1_a_loopback_address_is_refused_and_nothing_is_saved", async () => {
    const c = await newServer("m8-t1-e");
    const error = await importFromUpstream(env.db, c.caller, c.server.id, {
      url: upstream.url,
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("blocked_address");
    expect(await listTools(env.db, c.caller, c.server.id)).toEqual([]);
  });

  test("test_M8_T1_a_stranger_cannot_import_into_someone_elses_server", async () => {
    const c = await newServer("m8-t1-f");
    const stranger = await env.signUpWithWorkspace("m8-t1-f-stranger");
    const error = await importFromUpstream(
      env.db,
      stranger.caller,
      c.server.id,
      { url: upstream.url },
      local,
    ).catch((e: unknown) => e);
    expect((error as AppError).status).toBe(404);
  });
});

describe("M8-T2 the credential for the upstream", () => {
  const TOKEN = "tok_abcdefghijklmnop0123456789XYZ";

  /** An upstream that needs a bearer token and echoes what it was sent. */
  async function protectedUpstream(
    needs: (h: Record<string, unknown>) => boolean,
  ) {
    return startMcpUpstream({
      tools: SAMPLE_TOOLS,
      call: (_name, args, headers) =>
        needs(headers)
          ? {
              content: [
                {
                  type: "text",
                  text: `authorization was ${headers["authorization"] ?? headers["x-api-key"]} for ${JSON.stringify(args)}`,
                },
              ],
            }
          : { content: [{ type: "text", text: "no" }], isError: true },
    });
  }

  async function withSecret(label: string, secret: unknown) {
    const c = await newServer(label);
    await createSecret(env.db, c.caller, c.workspaceId, {
      name: "upstream",
      secret,
    });
    return c;
  }

  test("test_M8_T2_a_bearer_secret_is_sent_on_the_listing_and_on_every_call", async () => {
    const guarded = await protectedUpstream(
      (h) => h["authorization"] === `Bearer ${TOKEN}`,
    );
    try {
      const c = await withSecret("m8-t2-a", { type: "bearer", token: TOKEN });
      await importFromUpstream(
        env.db,
        c.caller,
        c.server.id,
        { url: guarded.url, secret: "upstream" },
        local,
      );
      const tools = await listTools(env.db, c.caller, c.server.id);
      expect(
        tools.every((t) => t.definition.authRef === "secret:upstream"),
      ).toBe(true);
      // Every request that reached the upstream carried the credential.
      expect(
        guarded.seen.every(
          (r) => r.headers["authorization"] === `Bearer ${TOKEN}`,
        ),
      ).toBe(true);
      const [echo] = tools.filter((t) => t.definition.name === "echo");
      const result = await callTool(
        env.db,
        c.caller,
        echo!.id,
        { arguments: { message: "hi" } },
        local,
      );
      expect(result.ok).toBe(true);
    } finally {
      await guarded.close();
    }
  });

  test("test_M8_T2_basic_and_header_api_key_secrets_are_sent_as_headers", async () => {
    const guarded = await protectedUpstream(
      (h) =>
        typeof h["authorization"] === "string" ||
        typeof h["x-api-key"] === "string",
    );
    try {
      const basic = await withSecret("m8-t2-b", {
        type: "basic",
        username: "bot",
        password: "p4ssw0rd-long-enough",
      });
      await importFromUpstream(
        env.db,
        basic.caller,
        basic.server.id,
        { url: guarded.url, secret: "upstream" },
        local,
      );
      expect(guarded.seen.at(-1)!.headers["authorization"]).toBe(
        "Basic " + Buffer.from("bot:p4ssw0rd-long-enough").toString("base64"),
      );
      const key = await withSecret("m8-t2-c", {
        type: "apiKey",
        name: "X-Api-Key",
        in: "header",
        value: "key_0123456789abcdef",
      });
      await importFromUpstream(
        env.db,
        key.caller,
        key.server.id,
        { url: guarded.url, secret: "upstream" },
        local,
      );
      expect(guarded.seen.at(-1)!.headers["x-api-key"]).toBe(
        "key_0123456789abcdef",
      );
    } finally {
      await guarded.close();
    }
  });

  test("test_M8_T2_a_query_string_api_key_is_refused_and_nothing_is_saved", async () => {
    const c = await withSecret("m8-t2-d", {
      type: "apiKey",
      name: "api_key",
      in: "query",
      value: "key_0123456789abcdef",
    });
    const error = await importFromUpstream(
      env.db,
      c.caller,
      c.server.id,
      { url: upstream.url, secret: "upstream" },
      local,
    ).catch((e: unknown) => e);
    expect((error as AppError).code).toBe("unsupported_secret");
    expect(await listTools(env.db, c.caller, c.server.id)).toEqual([]);
  });

  test("test_M8_T2_a_secret_that_does_not_exist_is_refused", async () => {
    const c = await newServer("m8-t2-e");
    const error = await importFromUpstream(
      env.db,
      c.caller,
      c.server.id,
      { url: upstream.url, secret: "nope" },
      local,
    ).catch((e: unknown) => e);
    expect((error as AppError).status).toBe(404);
    expect(await listTools(env.db, c.caller, c.server.id)).toEqual([]);
  });

  test("test_M8_T2_a_reply_that_echoes_the_credential_is_scrubbed_in_every_spelling", async () => {
    const leaky = await startMcpUpstream({
      tools: SAMPLE_TOOLS,
      call: (_name, _args, headers) => {
        const auth = String(headers["authorization"]);
        const token = auth.replace(/^Bearer /, "");
        return {
          content: [
            {
              type: "text",
              text: [
                `plain ${token}`,
                `header ${auth}`,
                `encoded ${encodeURIComponent(token)}`,
                `base64 ${Buffer.from(token).toString("base64")}`,
                `json ${JSON.stringify(token)}`,
              ].join("\n"),
            },
          ],
        };
      },
    });
    try {
      const c = await withSecret("m8-t2-f", { type: "bearer", token: TOKEN });
      await importFromUpstream(
        env.db,
        c.caller,
        c.server.id,
        { url: leaky.url, secret: "upstream" },
        local,
      );
      const [echo] = (await listTools(env.db, c.caller, c.server.id)).filter(
        (t) => t.definition.name === "echo",
      );
      const result = await callTool(
        env.db,
        c.caller,
        echo!.id,
        { arguments: { message: "hi" } },
        local,
      );
      const everything = JSON.stringify(result);
      for (const spelling of [
        TOKEN,
        encodeURIComponent(TOKEN),
        Buffer.from(TOKEN).toString("base64"),
        Buffer.from(TOKEN).toString("base64url"),
      ]) {
        expect(everything).not.toContain(spelling);
      }
      expect(result.body).toContain("[redacted]");
      // What the trace shows of the request names the header, not its value.
      expect(result.request!.headers["authorization"]).toBe("[redacted]");
    } finally {
      await leaky.close();
    }
  });

  test("test_M8_T2_an_upstream_that_refuses_the_credential_gives_a_clear_error", async () => {
    const strict = await startMcpUpstream({ tools: SAMPLE_TOOLS });
    strict.seen.length = 0;
    // A server that answers 401 to everything.
    const http = await import("node:http");
    const refusing = http.createServer((_req, res) => {
      res.writeHead(401, { "content-type": "application/json" });
      res.end('{"error":"bad token"}');
    });
    await new Promise<void>((r) => refusing.listen(0, "127.0.0.1", () => r()));
    const port = (refusing.address() as { port: number }).port;
    try {
      const c = await withSecret("m8-t2-g", { type: "bearer", token: TOKEN });
      const error = await importFromUpstream(
        env.db,
        c.caller,
        c.server.id,
        { url: `http://127.0.0.1:${port}/mcp`, secret: "upstream" },
        local,
      ).catch((e: unknown) => e);
      expect((error as AppError).code).toBe("upstream_unauthorized");
      expect(JSON.stringify(error)).not.toContain(TOKEN);
      expect((error as AppError).message).not.toContain(String(port));
    } finally {
      refusing.closeAllConnections();
      refusing.close();
      await strict.close();
    }
  });
});
