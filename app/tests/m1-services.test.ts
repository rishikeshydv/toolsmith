import { beforeAll, describe, expect, test } from "vitest";
import { AppError } from "../src/server/errors";
import {
  createServer,
  createTool,
  getServer,
  getTool,
  listServers,
  listToolVersions,
  listTools,
  updateTool,
} from "../src/server/services";
import { makeEnv, validTool } from "./helpers";

let env: Awaited<ReturnType<typeof makeEnv>>;

beforeAll(async () => {
  env = await makeEnv();
}, 60_000);

async function failure(promise: Promise<unknown>): Promise<AppError> {
  try {
    await promise;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error("expected the call to be rejected, but it succeeded");
}

describe("M1-D1 sign up, workspace, empty server", () => {
  test("test_M1_D1_signup_workspace_empty_server", async () => {
    const alice = await env.signUpWithWorkspace("alice");
    const server = await createServer(env.db, alice.caller, alice.workspaceId, {
      name: "Petstore",
    });
    expect(server.name).toBe("Petstore");
    expect(await listTools(env.db, alice.caller, server.id)).toEqual([]);
    expect(
      await listServers(env.db, alice.caller, alice.workspaceId),
    ).toHaveLength(1);
  });

  test("test_M1_D1_other_workspaces_cannot_see_or_use_it", async () => {
    const alice = await env.signUpWithWorkspace("alice2");
    const bob = await env.signUpWithWorkspace("bob");
    const server = await createServer(env.db, alice.caller, alice.workspaceId, {
      name: "Private",
    });
    expect(
      (await failure(getServer(env.db, bob.caller, server.id))).status,
    ).toBe(404);
    expect(
      (await failure(listServers(env.db, bob.caller, alice.workspaceId)))
        .status,
    ).toBe(404);
    expect(
      (await failure(createTool(env.db, bob.caller, server.id, validTool)))
        .status,
    ).toBe(404);
  });

  test("test_M1_D1_empty_server_name_rejected", async () => {
    const carol = await env.signUpWithWorkspace("carol");
    const err = await failure(
      createServer(env.db, carol.caller, carol.workspaceId, { name: "  " }),
    );
    expect(err.status).toBe(400);
  });
});

describe("M1-D2 tool CRUD and versions", () => {
  test("test_M1_D2_tool_crud_and_versions", async () => {
    const dave = await env.signUpWithWorkspace("dave");
    const server = await createServer(env.db, dave.caller, dave.workspaceId, {
      name: "S",
    });

    const created = await createTool(env.db, dave.caller, server.id, validTool);
    expect(created.version).toBe(1);

    const read = await getTool(env.db, dave.caller, created.id);
    expect(read.definition).toEqual(validTool);

    const edited = { ...validTool, description: "Fetch a pet, by id." };
    const updated = await updateTool(env.db, dave.caller, created.id, edited);
    expect(updated.version).toBe(2);
    const again = await updateTool(env.db, dave.caller, created.id, {
      ...edited,
      name: "get_pet_v2",
    });
    expect(again.version).toBe(3);

    // Current is the latest; old versions are still readable and unchanged.
    expect((await getTool(env.db, dave.caller, created.id)).version).toBe(3);
    expect(
      (await getTool(env.db, dave.caller, created.id, 1)).definition,
    ).toEqual(validTool);
    expect(
      (await getTool(env.db, dave.caller, created.id, 2)).definition
        .description,
    ).toBe("Fetch a pet, by id.");

    const history = await listToolVersions(env.db, dave.caller, created.id);
    expect(history.map((v) => v.version)).toEqual([3, 2, 1]);

    const listed = await listTools(env.db, dave.caller, server.id);
    expect(listed).toHaveLength(1);
    expect(listed[0]!.definition.name).toBe("get_pet_v2");
  });

  test("test_M1_D2_simultaneous_saves_get_distinct_versions", async () => {
    const erin = await env.signUpWithWorkspace("erin");
    const server = await createServer(env.db, erin.caller, erin.workspaceId, {
      name: "S",
    });
    const tool = await createTool(env.db, erin.caller, server.id, validTool);
    const saves = await Promise.all(
      [1, 2, 3, 4].map((n) =>
        updateTool(env.db, erin.caller, tool.id, {
          ...validTool,
          description: `edit ${n}`,
        }),
      ),
    );
    expect(saves.map((s) => s.version).sort()).toEqual([2, 3, 4, 5]);
  });
});

describe("M1-D3 invalid definitions are rejected", () => {
  const bad: [string, Record<string, unknown>, string][] = [
    ["bad name", { ...validTool, name: "9 not valid!" }, "name"],
    ["empty description", { ...validTool, description: "   " }, "description"],
    [
      "input schema is not an object",
      { ...validTool, inputSchema: { type: "string" } },
      "inputSchema",
    ],
    [
      "input schema is invalid JSON Schema",
      { ...validTool, inputSchema: { type: "object", properties: 5 } },
      "inputSchema",
    ],
    [
      "unknown execution type",
      { ...validTool, executionType: "cli" },
      "executionType",
    ],
    [
      "raw secret in authRef",
      { ...validTool, authRef: "sk-live-1234567890abcdef" },
      "authRef",
    ],
    ["missing field", { name: "only_a_name" }, "description"],
  ];

  test.each(bad)("test_M1_D3_rejects_%s", async (_label, input, field) => {
    const frank = await env.signUpWithWorkspace("frank");
    const server = await createServer(env.db, frank.caller, frank.workspaceId, {
      name: "S",
    });
    const err = await failure(
      createTool(env.db, frank.caller, server.id, input),
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_input");
    expect(err.issues.some((i) => i.path === field)).toBe(true);
    expect(err.message.length).toBeGreaterThan(0);
    // Nothing was written.
    expect(await listTools(env.db, frank.caller, server.id)).toEqual([]);
  });

  test("test_M1_D3_invalid_update_creates_no_new_version", async () => {
    const gina = await env.signUpWithWorkspace("gina");
    const server = await createServer(env.db, gina.caller, gina.workspaceId, {
      name: "S",
    });
    const tool = await createTool(env.db, gina.caller, server.id, validTool);
    const err = await failure(
      updateTool(env.db, gina.caller, tool.id, { ...validTool, name: "" }),
    );
    expect(err.status).toBe(400);
    expect((await getTool(env.db, gina.caller, tool.id)).version).toBe(1);
  });

  test("test_M1_D3_duplicate_name_is_rejected_with_409", async () => {
    const hank = await env.signUpWithWorkspace("hank");
    const server = await createServer(env.db, hank.caller, hank.workspaceId, {
      name: "S",
    });
    await createTool(env.db, hank.caller, server.id, validTool);
    const err = await failure(
      createTool(env.db, hank.caller, server.id, validTool),
    );
    expect(err.status).toBe(409);
    expect(err.code).toBe("name_taken");
  });
});
