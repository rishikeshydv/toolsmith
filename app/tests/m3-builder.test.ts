import { beforeAll, describe, expect, test } from "vitest";
import { AppError } from "../src/server/errors";
import { createSecret } from "../src/server/secrets-service";
import {
  copyTool,
  createServer,
  createTool,
  getTool,
  importTools,
  listRemovedTools,
  listToolVersions,
  listTools,
  listWorkspaceTools,
  removeTool,
  restoreTool,
  revertTool,
  updateTool,
} from "../src/server/services";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { lintTool } from "../src/shared/tool-lint";
import { makeEnv, restTool } from "./helpers";

let env: Awaited<ReturnType<typeof makeEnv>>;
beforeAll(async () => {
  env = await makeEnv();
}, 60_000);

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
    name: "Main",
  });
  return { ...user, server };
}
async function another(a: Awaited<ReturnType<typeof setup>>, name: string) {
  return createServer(env.db, a.caller, a.workspaceId, { name });
}

const base = "https://api.example.com/v1";
const goodTool = (name = "get_order") => ({
  ...restTool(base, "/orders/{orderId}", { name }),
  description:
    "Fetch one customer order by its id, including its line items and status.",
  inputSchema: {
    type: "object",
    properties: {
      orderId: {
        type: "string",
        description: "The order's id, such as ORD-1001.",
      },
    },
    required: ["orderId"],
  },
  source: {
    kind: "rest",
    method: "get",
    path: "/orders/{orderId}",
    serverUrl: base,
    parameters: [{ name: "orderId", in: "path" }],
    bodyProperty: null,
    bodyContentType: null,
  },
});

describe("M3-D1 build and edit a server without writing code", () => {
  test("test_M3_D1_build_edit_copy_remove_restore_through_the_builder_calls", async () => {
    const a = await setup("build");
    const library = await another(a, "Library");

    // 1. A blank tool from the form's fields (the builder never asks for JSON).
    const created = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("get_order"),
    );
    expect(toolDefinitionSchema.safeParse(created.definition).success).toBe(
      true,
    );

    // 2. Edit name, description, request settings and inputs, as the form does.
    const edited = await updateTool(env.db, a.caller, created.id, {
      ...goodTool("get_order_v2"),
      description: "Fetch one order with its line items.",
      inputSchema: {
        type: "object",
        properties: {
          orderId: { type: "string", description: "The order's id." },
          expand: { type: "boolean", description: "Include line items." },
        },
        required: ["orderId"],
      },
    });
    expect(edited.version).toBe(2);
    expect(edited.definition.name).toBe("get_order_v2");

    // 3. Drag a tool from the library onto this server (a copy with its own history).
    const inLibrary = await createTool(
      env.db,
      a.caller,
      library.id,
      goodTool("list_orders"),
    );
    const dropped = await copyTool(env.db, a.caller, a.server.id, {
      fromToolId: inLibrary.id,
    });
    expect(dropped.version).toBe(1);
    expect(dropped.id).not.toBe(inLibrary.id);
    expect(dropped.definition).toEqual(inLibrary.definition);
    expect(
      (await listTools(env.db, a.caller, a.server.id))
        .map((t) => t.definition.name)
        .sort(),
    ).toEqual(["get_order_v2", "list_orders"]);
    // Editing the copy does not touch the original.
    await updateTool(env.db, a.caller, dropped.id, {
      ...goodTool("list_orders"),
      description: "A changed copy that lists orders.",
    });
    expect((await getTool(env.db, a.caller, inLibrary.id)).version).toBe(1);

    // 4. Remove, then restore.
    await removeTool(env.db, a.caller, dropped.id);
    expect(
      (await listTools(env.db, a.caller, a.server.id)).map(
        (t) => t.definition.name,
      ),
    ).toEqual(["get_order_v2"]);
    expect(
      (await listRemovedTools(env.db, a.caller, a.server.id)).map(
        (t) => t.definition.name,
      ),
    ).toEqual(["list_orders"]);
    await restoreTool(env.db, a.caller, dropped.id);
    expect(await listTools(env.db, a.caller, a.server.id)).toHaveLength(2);
  });

  test("test_M3_D1_the_library_lists_tools_across_the_workspace_only", async () => {
    const a = await setup("lib");
    const other = await another(a, "Other");
    await createTool(env.db, a.caller, a.server.id, goodTool("one_tool"));
    await createTool(env.db, a.caller, other.id, goodTool("two_tool"));
    const stranger = await setup("lib-stranger");
    await createTool(
      env.db,
      stranger.caller,
      stranger.server.id,
      goodTool("secret_tool"),
    );

    const lib = await listWorkspaceTools(env.db, a.caller, a.workspaceId);
    expect(lib.map((l) => l.tool.definition.name).sort()).toEqual([
      "one_tool",
      "two_tool",
    ]);
    expect(
      lib.find((l) => l.tool.definition.name === "two_tool")!.server.name,
    ).toBe("Other");
    expect(
      (
        await failure(
          listWorkspaceTools(env.db, stranger.caller, a.workspaceId),
        )
      ).status,
    ).toBe(404);
  });

  test("test_M3_D1_copy_rules", async () => {
    const a = await setup("copyrules");
    const b = await setup("copyrules2");
    const second = await another(a, "Second");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("shared_name"),
    );

    // A name already on the target server is refused, but can be changed during the copy.
    await createTool(env.db, a.caller, second.id, goodTool("shared_name"));
    expect(
      (
        await failure(
          copyTool(env.db, a.caller, second.id, { fromToolId: tool.id }),
        )
      ).code,
    ).toBe("name_taken");
    const renamed = await copyTool(env.db, a.caller, second.id, {
      fromToolId: tool.id,
      name: "shared_name_copy",
    });
    expect(renamed.definition.name).toBe("shared_name_copy");

    // Never across workspaces, and never from a workspace the caller is not in.
    expect(
      (
        await failure(
          copyTool(env.db, b.caller, b.server.id, { fromToolId: tool.id }),
        )
      ).status,
    ).toBe(404);
    expect(
      (
        await failure(
          copyTool(env.db, a.caller, b.server.id, { fromToolId: tool.id }),
        )
      ).status,
    ).toBe(404);
  });

  test("test_M3_D1_copying_a_python_tool_brings_its_source_file", async () => {
    const a = await setup("pycopy");
    const target = await another(a, "Target");
    const code = "def add(x: int, y: int) -> int:\n    return x + y\n";
    await importTools(env.db, a.caller, a.server.id, {
      definitions: [
        toolDefinitionSchema.parse({
          name: "add",
          description: "Add two numbers together.",
          inputSchema: {
            type: "object",
            properties: { x: { type: "integer" }, y: { type: "integer" } },
          },
          executionType: "python",
          authRef: null,
          source: { kind: "python", file: "math.py", function: "add" },
        }),
      ],
      skipped: [],
      warnings: [],
      files: [{ path: "math.py", content: code }],
    });
    const [tool] = await listTools(env.db, a.caller, a.server.id);
    await copyTool(env.db, a.caller, target.id, { fromToolId: tool!.id });
    const { schema } = await import("../src/server/db");
    const { eq } = await import("drizzle-orm");
    const files = await env.db
      .select()
      .from(schema.serverFiles)
      .where(eq(schema.serverFiles.serverId, target.id));
    expect(files.map((f) => [f.path, f.content])).toEqual([["math.py", code]]);
  });
});

describe("M3-D4 every edit is a new version and can be reverted", () => {
  test("test_M3_D4_each_edit_adds_a_version_and_revert_restores_content_as_a_new_one", async () => {
    const a = await setup("rev");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("get_order"),
    );
    await updateTool(env.db, a.caller, tool.id, {
      ...goodTool("get_order"),
      description: "Second wording of the description here.",
    });
    await updateTool(env.db, a.caller, tool.id, {
      ...goodTool("get_order"),
      description: "Third wording of the description here.",
    });
    expect((await getTool(env.db, a.caller, tool.id)).version).toBe(3);

    const reverted = await revertTool(env.db, a.caller, tool.id, 1);
    expect(reverted.version).toBe(4); // history is appended to, never rewritten
    expect(reverted.definition).toEqual(tool.definition);

    const history = await listToolVersions(env.db, a.caller, tool.id);
    expect(history.map((v) => v.version)).toEqual([4, 3, 2, 1]);
    // Old versions are unchanged.
    expect(history.find((v) => v.version === 2)!.definition.description).toBe(
      "Second wording of the description here.",
    );
    expect(history.find((v) => v.version === 3)!.definition.description).toBe(
      "Third wording of the description here.",
    );

    // Reverting to a version that does not exist is a clean 404.
    expect(
      (await failure(revertTool(env.db, a.caller, tool.id, 99))).status,
    ).toBe(404);
  });

  test("test_M3_D4_a_revert_can_itself_be_reverted", async () => {
    const a = await setup("rev2");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("get_order"),
    );
    await updateTool(env.db, a.caller, tool.id, {
      ...goodTool("get_order"),
      description: "A different description for the tool.",
    });
    await revertTool(env.db, a.caller, tool.id, 1);
    const back = await revertTool(env.db, a.caller, tool.id, 2);
    expect(back.version).toBe(4);
    expect(back.definition.description).toBe(
      "A different description for the tool.",
    );
  });

  test("test_M3_D4_removal_keeps_history_and_restore_brings_it_back", async () => {
    const a = await setup("rem");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("get_order"),
    );
    await updateTool(env.db, a.caller, tool.id, {
      ...goodTool("get_order"),
      description: "Edited before it was removed, still long.",
    });
    await removeTool(env.db, a.caller, tool.id);

    expect(await listTools(env.db, a.caller, a.server.id)).toEqual([]);
    expect((await getTool(env.db, a.caller, tool.id)).removed).toBe(true);
    expect(
      (await listToolVersions(env.db, a.caller, tool.id)).map((v) => v.version),
    ).toEqual([2, 1]);
    expect(
      (
        await failure(
          updateTool(env.db, a.caller, tool.id, goodTool("get_order")),
        )
      ).code,
    ).toBe("tool_removed");

    const restored = await restoreTool(env.db, a.caller, tool.id);
    expect(restored.version).toBe(2);
    expect(restored.removed).toBe(false);
    expect(await listTools(env.db, a.caller, a.server.id)).toHaveLength(1);
  });

  test("test_M3_D4_a_removed_tools_name_can_be_reused_and_restore_then_conflicts", async () => {
    const a = await setup("reuse");
    const first = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("get_order"),
    );
    await removeTool(env.db, a.caller, first.id);
    await createTool(env.db, a.caller, a.server.id, goodTool("get_order"));
    expect((await failure(restoreTool(env.db, a.caller, first.id))).code).toBe(
      "name_taken",
    );
    // Renaming the active one frees the name for the restore.
    const [active] = await listTools(env.db, a.caller, a.server.id);
    await updateTool(env.db, a.caller, active!.id, goodTool("get_order_new"));
    expect(
      (await restoreTool(env.db, a.caller, first.id)).definition.name,
    ).toBe("get_order");
  });

  test("test_M3_D4_revert_and_restore_respect_the_workspace_boundary", async () => {
    const a = await setup("bound");
    const b = await setup("bound2");
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      goodTool("get_order"),
    );
    await updateTool(env.db, a.caller, tool.id, {
      ...goodTool("get_order"),
      description: "A second version that is long enough.",
    });
    for (const attempt of [
      () => revertTool(env.db, b.caller, tool.id, 1),
      () => removeTool(env.db, b.caller, tool.id),
      () => restoreTool(env.db, b.caller, tool.id),
    ]) {
      expect((await failure(attempt())).status).toBe(404);
    }
    expect((await getTool(env.db, a.caller, tool.id)).version).toBe(2);
  });

  test("test_M3_D4_restore_refuses_when_its_secret_is_gone", async () => {
    const a = await setup("restsec");
    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "key1",
      secret: { type: "bearer", token: "token-value-12345" },
    });
    const tool = await createTool(env.db, a.caller, a.server.id, {
      ...goodTool("get_order"),
      authRef: "secret:key1",
    });
    await removeTool(env.db, a.caller, tool.id);
    // Repoint is impossible while removed, so delete the secret directly to simulate it going away.
    const { schema } = await import("../src/server/db");
    const { and, eq } = await import("drizzle-orm");
    await env.db
      .delete(schema.secrets)
      .where(
        and(
          eq(schema.secrets.workspaceId, a.workspaceId),
          eq(schema.secrets.name, "key1"),
        ),
      );
    expect((await failure(restoreTool(env.db, a.caller, tool.id))).code).toBe(
      "unknown_secret",
    );
  });
});

describe("M3-T4 weak tools are flagged", () => {
  const def = (over: Record<string, unknown>) =>
    toolDefinitionSchema.parse({ ...goodTool("get_order"), ...over });
  const codes = (d: ReturnType<typeof def>) => lintTool(d).map((w) => w.code);

  test("test_M3_a_well_made_tool_has_no_flags", () => {
    expect(lintTool(def({}))).toEqual([]);
  });

  test("test_M3_missing_or_placeholder_descriptions_are_flagged", () => {
    expect(codes(def({ description: "Calls get_order." }))).toContain(
      "generic_description",
    );
    expect(codes(def({ description: "GET /orders/{orderId}" }))).toContain(
      "generic_description",
    );
    expect(codes(def({ description: "Gets order." }))).toContain(
      "short_description",
    );
  });

  test("test_M3_untyped_and_undescribed_inputs_are_flagged_by_name", () => {
    const d = def({
      inputSchema: {
        type: "object",
        properties: {
          a: {},
          b: { type: "string" },
          c: { type: "string", description: "Fine." },
        },
      },
    });
    const warnings = lintTool(d);
    expect(warnings.find((w) => w.code === "untyped_input")!.field).toBe(
      "inputSchema.a",
    );
    expect(warnings.find((w) => w.code === "undescribed_inputs")!.message).toBe(
      "2 of 3 inputs have no description.",
    );
  });

  test("test_M3_throwaway_names_and_uncallable_rest_tools_are_flagged", () => {
    expect(codes(def({ name: "op_x" }))).toContain("generic_name");
    expect(codes(def({ name: "test" }))).toContain("generic_name");
    const noUrl = def({ source: { ...goodTool().source, serverUrl: null } });
    expect(codes(noUrl)).toContain("not_callable");
    expect(codes(def({ source: undefined }))).toContain("not_callable");
  });

  test("test_M3_flags_never_block_saving", async () => {
    const a = await setup("weak");
    const weak = await createTool(env.db, a.caller, a.server.id, {
      ...restTool(base, "/x", { name: "op_x", description: "Calls op_x." }),
      inputSchema: { type: "object", properties: { a: {} } },
    });
    expect(lintTool(weak.definition).length).toBeGreaterThan(2);
  });
});
