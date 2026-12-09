import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { appRouter } from "../src/server/trpc";
import { makeEnv, restTool, startUpstream } from "./helpers";

// The UI talks to the server through tRPC. These tests load the real router
// (a bad procedure name makes it crash on load, which breaks every page) and
// call procedures the way the pages do.

let env: Awaited<ReturnType<typeof makeEnv>>;
let upstream: Awaited<ReturnType<typeof startUpstream>>;
beforeAll(async () => {
  env = await makeEnv();
  upstream = await startUpstream();
}, 60_000);
afterAll(() => upstream.close());

describe("tRPC router, as the pages use it", () => {
  test("test_M3_trpc_router_loads_and_has_the_procedures_the_pages_call", () => {
    const names = Object.keys(appRouter._def.procedures);
    for (const expected of [
      "server.list",
      "server.get",
      "server.create",
      "tool.list",
      "tool.get",
      "tool.create",
      "tool.update",
      "tool.versions",
      "tool.removed",
      "tool.remove",
      "tool.restore",
      "tool.revert",
      "tool.copy",
      "tool.invoke",
      "library.list",
      "secret.list",
      "secret.create",
      "secret.rotate",
      "secret.delete",
    ]) {
      expect(names, `missing procedure ${expected}`).toContain(expected);
    }
  });

  test("test_M3_trpc_the_builder_flow_works_end_to_end", async () => {
    const user = await env.signUpWithWorkspace("trpc");
    const api = appRouter.createCaller({ db: env.db, caller: user.caller });

    const main = await api.server.create({
      workspaceId: user.workspaceId,
      name: "Main",
    });
    const lib = await api.server.create({
      workspaceId: user.workspaceId,
      name: "Library",
    });
    expect(
      (await api.server.list({ workspaceId: user.workspaceId })).map(
        (s) => s.name,
      ),
    ).toEqual(["Main", "Library"]);

    await api.secret.create({
      workspaceId: user.workspaceId,
      name: "upstream-key",
      secret: {
        type: "apiKey",
        name: "X-Api-Key",
        in: "header",
        value: "header-key-12345",
      },
    });
    const secrets = await api.secret.list({ workspaceId: user.workspaceId });
    expect(secrets.map((s) => s.name)).toEqual(["upstream-key"]);
    expect(JSON.stringify(secrets)).not.toContain("header-key-12345");

    const tool = await api.tool.create({
      serverId: lib.id,
      definition: restTool(upstream.baseUrl, "/key-header", {
        authRef: "secret:upstream-key",
      }),
    });
    const library = await api.library.list({ workspaceId: user.workspaceId });
    expect(library.map((l) => l.tool.id)).toEqual([tool.id]);

    const copied = await api.tool.copy({
      serverId: main.id,
      fromToolId: tool.id,
    });
    expect(copied.version).toBe(1);

    await api.tool.update({
      toolId: copied.id,
      definition: {
        ...copied.definition,
        description: "A reworded description that is long enough.",
      },
    });
    const reverted = await api.tool.revert({ toolId: copied.id, version: 1 });
    expect(reverted.version).toBe(3);
    expect(
      (await api.tool.versions({ toolId: copied.id })).map((v) => v.version),
    ).toEqual([3, 2, 1]);

    await api.tool.remove({ toolId: copied.id });
    expect(await api.tool.list({ serverId: main.id })).toEqual([]);
    expect(
      (await api.tool.removed({ serverId: main.id })).map((t) => t.id),
    ).toEqual([copied.id]);
    await api.tool.restore({ toolId: copied.id });
    expect(await api.tool.list({ serverId: main.id })).toHaveLength(1);
  });

  test("test_M3_trpc_service_errors_keep_their_clear_messages", async () => {
    const user = await env.signUpWithWorkspace("trpc2");
    const api = appRouter.createCaller({ db: env.db, caller: user.caller });
    const server = await api.server.create({
      workspaceId: user.workspaceId,
      name: "S",
    });
    const error = await api.tool
      .create({ serverId: server.id, definition: { name: "9 bad" } })
      .catch((e: unknown) => e as { code: string; message: string });
    expect(error).toMatchObject({ code: "BAD_REQUEST" });
    expect((error as { message: string }).message).toContain("name:");
  });
});
