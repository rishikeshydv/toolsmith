import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { beforeAll, describe, expect, test } from "vitest";
import { schema } from "../src/server/db";
import { AppError } from "../src/server/errors";
import { parseOpenApi } from "../src/server/importers/openapi";
import { createServer, importTools, listTools } from "../src/server/services";
import { makeEnv } from "./helpers";

const fixture = (name: string) =>
  readFileSync(
    path.resolve(process.cwd(), "../fixtures/openapi", name),
    "utf8",
  );

let env: Awaited<ReturnType<typeof makeEnv>>;

beforeAll(async () => {
  env = await makeEnv();
}, 60_000);

async function newServer(label: string) {
  const user = await env.signUpWithWorkspace(label);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: "S",
  });
  return { ...user, server };
}

async function files(serverId: string) {
  return env.db
    .select()
    .from(schema.serverFiles)
    .where(eq(schema.serverFiles.serverId, serverId));
}

describe("M2 saving an import", () => {
  test("test_M2_D1_import_saves_every_tool_with_a_report", async () => {
    const a = await newServer("imp-a");
    const parsed = parseOpenApi(fixture("petstore.yaml"));
    const report = await importTools(env.db, a.caller, a.server.id, parsed);

    expect(report.created.map((c) => c.name).sort()).toEqual([
      "createPets",
      "listPets",
      "showPetById",
    ]);
    expect(report.skipped).toEqual([]);

    const saved = await listTools(env.db, a.caller, a.server.id);
    expect(saved).toHaveLength(3);
    expect(
      saved.every(
        (t) => t.version === 1 && t.definition.source?.kind === "openapi",
      ),
    ).toBe(true);
  });

  test("test_M2_D4_reimport_skips_existing_names_and_says_why", async () => {
    const b = await newServer("imp-b");
    const parsed = parseOpenApi(fixture("petstore.yaml"));
    await importTools(env.db, b.caller, b.server.id, parsed);
    const again = await importTools(env.db, b.caller, b.server.id, parsed);

    expect(again.created).toEqual([]);
    expect(again.skipped.map((s) => s.item).sort()).toEqual([
      "createPets",
      "listPets",
      "showPetById",
    ]);
    expect(
      again.skipped.every((s) => s.reason.includes("already exists")),
    ).toBe(true);
    expect(await listTools(env.db, b.caller, b.server.id)).toHaveLength(3);
  });

  test("test_M2_D4_created_plus_skipped_accounts_for_everything", async () => {
    const c = await newServer("imp-c");
    const parsed = parseOpenApi(fixture("webhook-example.yaml"));
    const report = await importTools(env.db, c.caller, c.server.id, parsed);
    expect(report.created.length + report.skipped.length).toBe(
      parsed.definitions.length + parsed.skipped.length,
    );
  });

  test("test_M2_D3_invalid_spec_leaves_the_server_untouched", async () => {
    const d = await newServer("imp-d");
    expect(() =>
      parseOpenApi("openapi: 3.0.0\npaths:\n  /a:\n   get: [unclosed\n"),
    ).toThrow(AppError);
    // The parse failed before saving, so there is nothing to save.
    expect(await listTools(env.db, d.caller, d.server.id)).toEqual([]);
  });

  test("test_M2_D3_failure_part_way_rolls_everything_back", async () => {
    const e = await newServer("imp-e");
    const pythonTool = (name: string, file: string) => ({
      name,
      description: "A tool defined in a Python file.",
      inputSchema: { type: "object", properties: {} },
      executionType: "python" as const,
      authRef: null,
      source: { kind: "python" as const, file, function: name },
    });
    const first = { path: "a.py", content: "x = 1\n" };
    await importTools(env.db, e.caller, e.server.id, {
      definitions: [pythonTool("first_tool", "a.py")],
      skipped: [],
      warnings: [],
      files: [first],
    });

    // New file b.py comes first, then a.py with different content: the whole
    // import is refused, so b.py must not stay behind.
    const err = await importTools(env.db, e.caller, e.server.id, {
      definitions: [
        ...parseOpenApi(fixture("petstore.yaml")).definitions,
        pythonTool("second_tool", "b.py"),
        pythonTool("third_tool", "a.py"),
      ],
      skipped: [],
      warnings: [],
      files: [
        { path: "b.py", content: "y = 2\n" },
        { path: "a.py", content: "x = 999\n" },
      ],
    }).catch((x: unknown) => x);

    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(409);
    expect((await files(e.server.id)).map((f) => f.path)).toEqual(["a.py"]);
    expect(
      (await listTools(env.db, e.caller, e.server.id)).map(
        (t) => t.definition.name,
      ),
    ).toEqual(["first_tool"]);
  });

  test("test_M2_import_is_refused_for_users_outside_the_workspace", async () => {
    const owner = await newServer("imp-f");
    const stranger = await env.signUpWithWorkspace("imp-g");
    const err = await importTools(
      env.db,
      stranger.caller,
      owner.server.id,
      parseOpenApi(fixture("petstore.yaml")),
    ).catch((x: unknown) => x);
    expect((err as AppError).status).toBe(404);
    expect(await listTools(env.db, owner.caller, owner.server.id)).toEqual([]);
  });

  test("test_M2_D3_an_import_that_creates_no_tool_stores_no_files", async () => {
    const f = await newServer("imp-nofiles");
    const report = await importTools(env.db, f.caller, f.server.id, {
      definitions: [],
      skipped: [],
      warnings: [],
      files: [{ path: "comments.py", content: "# nothing here\n" }],
    });
    expect(report.created).toHaveLength(0);
    expect(await files(f.server.id)).toHaveLength(0);
  });

  const pyTool = (name: string, file: string) => ({
    name,
    description: "A tool defined in a Python file.",
    inputSchema: { type: "object", properties: {} },
    executionType: "python" as const,
    authRef: null,
    source: { kind: "python" as const, file, function: name },
  });

  test("test_M2_D3_helper_files_are_kept_when_a_tool_is_created", async () => {
    const h = await newServer("imp-helpers");
    await importTools(env.db, h.caller, h.server.id, {
      definitions: [pyTool("quad", "tools.py")],
      skipped: [],
      warnings: [],
      files: [
        { path: "tools.py", content: "from helpers import double\n" },
        { path: "helpers.py", content: "def double(x): return 2 * x\n" },
        { path: "pkg/__init__.py", content: "" },
      ],
    });
    expect((await files(h.server.id)).map((f) => f.path).sort()).toEqual([
      "helpers.py",
      "pkg/__init__.py",
      "tools.py",
    ]);
  });

  test("test_M2_D3_an_import_whose_tools_all_already_exist_stores_no_new_files", async () => {
    const d = await newServer("imp-dup");
    await importTools(env.db, d.caller, d.server.id, {
      definitions: [pyTool("same_name", "a.py")],
      skipped: [],
      warnings: [],
      files: [{ path: "a.py", content: "x = 1\n" }],
    });
    const report = await importTools(env.db, d.caller, d.server.id, {
      definitions: [pyTool("same_name", "b.py")],
      skipped: [],
      warnings: [],
      files: [{ path: "b.py", content: "y = 2\n" }],
    });
    expect(report.created).toHaveLength(0);
    expect((await files(d.server.id)).map((f) => f.path)).toEqual(["a.py"]);
  });

  test("test_M2_D3_a_changed_file_is_refused_even_when_the_import_creates_nothing", async () => {
    const c = await newServer("imp-changed");
    await importTools(env.db, c.caller, c.server.id, {
      definitions: [pyTool("only_tool", "helper.py")],
      skipped: [],
      warnings: [],
      files: [{ path: "helper.py", content: "x = 1\n" }],
    });
    const err = await importTools(env.db, c.caller, c.server.id, {
      definitions: [pyTool("only_tool", "helper.py")],
      skipped: [],
      warnings: [],
      files: [{ path: "helper.py", content: "x = 2\n" }],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).status).toBe(409);
    expect((await files(c.server.id))[0]!.content).toBe("x = 1\n");
  });

  test("test_M2_D3_new_files_are_counted_once_against_the_server_size_limit", async () => {
    const c = await newServer("imp-size-once");
    const big = (tag: string) => `# ${tag}\n` + "x".repeat(4 * 1024 * 1024);
    for (const [i, name] of ["one", "two"].entries()) {
      await importTools(env.db, c.caller, c.server.id, {
        definitions: [pyTool(`tool_${name}`, `${name}.py`)],
        skipped: [],
        warnings: [],
        files: [{ path: `${name}.py`, content: big(String(i)) }],
      });
    }
    expect(await files(c.server.id)).toHaveLength(2);
  }, 120_000);

  test("test_M2_D3_a_server_may_hold_only_so_many_files", async () => {
    const { MAX_SERVER_FILES } = await import("../src/server/services");
    const c = await newServer("imp-file-count");
    const filesOf = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({
        path: `m${from + i}.py`,
        content: "x = 1\n",
      }));
    await importTools(env.db, c.caller, c.server.id, {
      definitions: [pyTool("only_tool", "m0.py")],
      skipped: [],
      warnings: [],
      files: filesOf(0, MAX_SERVER_FILES),
    });
    expect(await files(c.server.id)).toHaveLength(MAX_SERVER_FILES);
    // One more file is refused, nothing of that import is kept.
    const err = await importTools(env.db, c.caller, c.server.id, {
      definitions: [pyTool("another_tool", "extra.py")],
      skipped: [],
      warnings: [],
      files: [{ path: "extra.py", content: "x = 1\n" }],
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("server_too_large");
    expect(await files(c.server.id)).toHaveLength(MAX_SERVER_FILES);
  }, 120_000);

  test("test_M2_D3_copying_a_tool_cannot_pass_the_file_limit", async () => {
    const { MAX_SERVER_FILES, copyTool } =
      await import("../src/server/services");
    const c = await newServer("imp-copy-limit");
    const other = await createServer(env.db, c.caller, c.workspaceId, {
      name: "Source",
    });
    await importTools(env.db, c.caller, other.id, {
      definitions: [pyTool("lib_tool", "lib.py")],
      skipped: [],
      warnings: [],
      files: [{ path: "lib.py", content: "x = 1\n" }],
    });
    await importTools(env.db, c.caller, c.server.id, {
      definitions: [pyTool("only_tool", "t0.py")],
      skipped: [],
      warnings: [],
      files: Array.from({ length: MAX_SERVER_FILES }, (_, i) => ({
        path: `t${i}.py`,
        content: "x = 1\n",
      })),
    });
    const [source] = await listTools(env.db, c.caller, other.id);
    const err = await copyTool(env.db, c.caller, c.server.id, {
      fromToolId: source!.id,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("server_too_large");
    // Nothing of the copy is kept: no file, no tool.
    expect(await files(c.server.id)).toHaveLength(MAX_SERVER_FILES);
    expect(await listTools(env.db, c.caller, c.server.id)).toHaveLength(1);
  }, 120_000);

  test("test_M2_D3_creating_and_saving_tools_obey_the_size_limit", async () => {
    const { createTool, updateTool } = await import("../src/server/services");
    const c = await newServer("imp-size-limit");
    // The weight goes in the input schema, whose size is not capped.
    const big = (name: string, kb: number, fill = "d") => ({
      ...pyTool(name, `${name}.py`),
      inputSchema: {
        type: "object",
        properties: {
          a: { type: "string", description: fill.repeat(kb * 1024) },
        },
      },
    });
    const first = await createTool(env.db, c.caller, c.server.id, big("t0", 1));
    // Each save adds a version; history counts, so saving ends in a refusal.
    let err: unknown = null;
    for (let i = 0; i < 200 && !err; i++) {
      await updateTool(
        env.db,
        c.caller,
        first.id,
        big("t0", 900, String(i % 10)),
      ).catch((e: unknown) => {
        err = e;
      });
    }
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("server_too_large");
    // The refused save kept nothing: a same-sized create is refused too.
    const next = await createTool(env.db, c.caller, c.server.id, big("t1", 900))
      .then(() => null)
      .catch((e: unknown) => e);
    expect((next as AppError).code).toBe("server_too_large");
  }, 120_000);

  test("test_M2_D3_a_server_may_hold_only_10_MB_of_python_files", async () => {
    const c = await newServer("imp-file-bytes");
    const file = (name: string) => ({
      path: `${name}.py`,
      content: "x".repeat(1024 * 1024 - 8),
    });
    const err = await importTools(env.db, c.caller, c.server.id, {
      definitions: [pyTool("only_tool", "f0.py")],
      skipped: [],
      warnings: [],
      files: Array.from({ length: 11 }, (_, i) => file(`f${i}`)),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe("server_too_large");
    expect(await files(c.server.id)).toHaveLength(0);
  }, 120_000);

  test("test_M2_D3_the_library_stops_when_definitions_add_up_to_16_MB", async () => {
    const { createTool, listWorkspaceTools } =
      await import("../src/server/services");
    const c = await newServer("imp-library-bytes");
    const second = await createServer(env.db, c.caller, c.workspaceId, {
      name: "Second",
    });
    const heavy = (name: string) => ({
      ...pyTool(name, `${name}.py`),
      inputSchema: {
        type: "object",
        properties: {
          a: { type: "string", description: "d".repeat(1024 * 1024 - 4096) },
        },
      },
    });
    for (const server of [c.server, second]) {
      for (let i = 0; i < 9; i++) {
        await createTool(
          env.db,
          c.caller,
          server.id,
          heavy(`tool_${server.name}_${i}`.toLowerCase()),
        );
      }
    }
    const library = await listWorkspaceTools(env.db, c.caller, c.workspaceId);
    expect(library.length).toBeGreaterThan(10);
    expect(library.length).toBeLessThan(18);
  }, 120_000);
});
