import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { AppError } from "../src/server/errors";
import { callTool } from "../src/server/execution/call";
import { importFromUpstream } from "../src/server/mcp-service";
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
