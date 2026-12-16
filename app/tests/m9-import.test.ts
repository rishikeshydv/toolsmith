import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { analyzePython } from "../src/server/importers/python";
import { createServer, importTools, listTools } from "../src/server/services";
import { makeEnv } from "./helpers";

// The importer's real answer for a package shaped like an agent's: model
// classes in one file, a tool that needs the agent's runtime, and a
// self-contained tool whose input is a model class from another file.
const fixture = JSON.parse(
  readFileSync(
    path.join(__dirname, "fixtures", "importer-campaign.json"),
    "utf8",
  ),
);

let env: Awaited<ReturnType<typeof makeEnv>>;

beforeAll(async () => {
  env = await makeEnv();
}, 60_000);

afterEach(() => vi.unstubAllGlobals());

function stubImporter() {
  vi.stubGlobal("fetch", (url: string | URL) =>
    String(url).includes("/v1/analyze")
      ? Promise.resolve(Response.json(fixture))
      : Promise.reject(new Error("unexpected request")),
  );
}

describe("M9 the importer's verdicts reach the import report", () => {
  test("test_M9_D2_a_runtime_bound_function_is_reported_with_its_schema_and_not_saved", async () => {
    stubImporter();
    const user = await env.signUpWithWorkspace("m9-a");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "Agent",
    });
    const analysis = await analyzePython(
      { files: fixture.files },
      user.caller.userId,
    );
    const report = await importTools(env.db, user.caller, server.id, analysis);

    // The self-contained tool is created; the runtime-bound one is not.
    expect(report.created.map((t) => t.name)).toEqual(["slug_for"]);
    const saved = await listTools(env.db, user.caller, server.id);
    expect(saved.map((t) => t.definition.name)).toEqual(["slug_for"]);

    // The report says why, names the upstream route, and keeps the schema.
    const reason = report.skipped.find((s) =>
      s.item.endsWith("aggregate_report.py::aggregate_report"),
    )!.reason;
    expect(reason).toContain("needs a runtime");
    expect(reason).toContain("MCP");
    expect(report.runtimeBound).toHaveLength(1);
    const bound = report.runtimeBound![0]!;
    expect(bound.reasons[0]).toContain("injected context");
    const args = (
      bound.inputSchema as {
        properties: { args: { properties: Record<string, unknown> } };
      }
    ).properties.args;
    expect(Object.keys(args.properties)).toEqual([
      "group_by",
      "metrics",
      "filters",
      "limit",
    ]);
  });

  test("test_M9_review_the_runtime_bound_list_in_the_report_is_bounded", async () => {
    const many = {
      ...fixture,
      runtime_bound: Array.from({ length: 3000 }, (_, i) => ({
        item: `t.py::f${i}`,
        reasons: ["takes the injected context"],
        input_schema: {
          type: "object",
          properties: {
            text: { type: "string", description: "x".repeat(2000) },
          },
        },
        description: `Function ${i}.`,
      })),
    };
    vi.stubGlobal("fetch", () => Promise.resolve(Response.json(many)));
    const analysis = await analyzePython(
      { files: fixture.files },
      "m9-cap-user",
    );
    expect(analysis.runtimeBound!.length).toBeLessThan(3000);
    expect(JSON.stringify(analysis.runtimeBound).length).toBeLessThanOrEqual(
      3 * 1024 * 1024,
    );
    expect(analysis.warnings.at(-1)).toMatch(
      /more functions that need a runtime/,
    );
  });

  test("test_M9_V1_the_report_says_which_saved_tools_can_run", async () => {
    vi.stubGlobal("fetch", () =>
      Promise.resolve(
        Response.json({ ...fixture, runnable: ["a.py::slug_for"] }),
      ),
    );
    const analysis = await analyzePython(
      { files: fixture.files },
      "m9-run-user",
    );
    const line = analysis.warnings.find((w) =>
      w.includes("no missing imports found"),
    );
    expect(line).toContain("slug_for");
    // It says what was looked at and does not promise that the tools run.
    expect(line).toMatch(/not a guarantee/);
    expect(line).toMatch(/inside functions|inside a function/);
    expect(analysis.warnings.join(" ")).not.toMatch(/can run in the sandbox/);
  });

  test("test_M9_W1_the_servers_pinned_requirements_go_to_the_importer", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", (_url: string | URL, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json(fixture));
    });
    await analyzePython({ files: fixture.files }, "m9-req-user", [
      "numpy==1.26.0",
      "PyYAML==6.0",
    ]);
    await analyzePython({ url: "https://github.com/o/r" }, "m9-req-user", [
      "numpy==1.26.0",
    ]);
    await analyzePython({ files: fixture.files }, "m9-req-user");
    expect(bodies[0]).toMatchObject({
      requirements: ["numpy==1.26.0", "PyYAML==6.0"],
    });
    expect(bodies[1]).toMatchObject({ requirements: ["numpy==1.26.0"] });
    expect(bodies[2]).toMatchObject({ requirements: [] });
  });

  test("test_M9_X5_include_lines_are_not_followed_and_the_report_says_so", async () => {
    const bodies: { requirements: string[] }[] = [];
    vi.stubGlobal("fetch", (_url: string | URL, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json(fixture));
    });
    const analysis = await analyzePython({ files: fixture.files }, "m9-x5a", [
      "-r base.txt",
      "numpy==1.26.0",
      "--requirement=more.txt",
    ]);
    expect(bodies[0]!.requirements).toEqual(["numpy==1.26.0"]);
    const line = analysis.warnings.find((w) => w.includes("(-r)"))!;
    expect(line).toContain("a requirements file include (-r) was not followed");
    expect(line).toContain("-r base.txt");
  });

  test("test_M9_X5_pins_that_do_not_fit_are_reported_not_dropped_silently", async () => {
    const bodies: { requirements: string[] }[] = [];
    vi.stubGlobal("fetch", (_url: string | URL, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Promise.resolve(Response.json(fixture));
    });
    const pins = Array.from({ length: 130 }, (_, i) => `lib${i}==1.0`);
    pins[3] = `x${"y".repeat(400)}==1`;
    const analysis = await analyzePython(
      { files: fixture.files },
      "m9-x5b",
      pins,
    );
    expect(bodies[0]!.requirements).toHaveLength(100);
    expect(bodies[0]!.requirements).not.toContain(pins[3]);
    const line = analysis.warnings.find((w) => w.includes("not read"))!;
    // One line over 300 characters, and the 30 lines past the 100th that were
    // left over after it was dropped (130 - 1 = 129 usable, 29 left out).
    expect(line).toContain("1 requirement line is longer than 300 characters");
    expect(line).toContain("29 requirement lines past the first 100");
  });

  test("test_M9_V1_a_long_runnable_list_is_cut_with_a_count", async () => {
    const definitions = Array.from({ length: 300 }, (_, i) => ({
      ...fixture.definitions[0],
      name: `f${i}`,
    }));
    const runnable = definitions.map((d) => `a.py::${d.name}`);
    vi.stubGlobal("fetch", () =>
      Promise.resolve(Response.json({ ...fixture, definitions, runnable })),
    );
    const analysis = await analyzePython(
      { files: fixture.files },
      "m9-run-user2",
    );
    const line = analysis.warnings.find((w) =>
      w.includes("no missing imports found"),
    )!;
    expect(line).toContain("and 250 more");
    expect(line.length).toBeLessThan(2000);
  });

  test("test_M9_D3_the_model_input_of_the_created_tool_is_a_real_schema", async () => {
    stubImporter();
    const user = await env.signUpWithWorkspace("m9-b");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "Agent",
    });
    const analysis = await analyzePython(
      { files: fixture.files },
      user.caller.userId,
    );
    await importTools(env.db, user.caller, server.id, analysis);
    const [tool] = await listTools(env.db, user.caller, server.id);
    expect(tool!.definition.inputSchema).toMatchObject({
      properties: {
        args: {
          type: "object",
          required: ["title"],
          properties: { max_length: { type: "integer", default: 40 } },
        },
      },
      required: ["args"],
    });
  });
});
