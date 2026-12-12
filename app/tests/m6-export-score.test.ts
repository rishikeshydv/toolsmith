import { readFileSync } from "node:fs";
import { unzipSync, strFromU8 } from "fflate";
import { beforeAll, describe, expect, test } from "vitest";
import { generated } from "../scripts/build-export-template.mjs";
import { buildExport, zipProject } from "../src/server/export/build-export";
import { createSecret } from "../src/server/secrets-service";
import { getSecurityScore } from "../src/server/security-service";
import { createServer, createTool, importTools } from "../src/server/services";
import { scoreServer, type ScoreInput } from "../src/shared/security-score";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { makeEnv, restTool } from "./helpers";

const def = (over: Record<string, unknown> = {}) =>
  toolDefinitionSchema.parse(
    restTool("https://api.example.com", "/items/{id}", {
      name: "get_item",
      description: "Fetches one item by its id from the example service.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", maxLength: 40 } },
        required: ["id"],
      },
      source: {
        kind: "rest",
        method: "get",
        path: "/items/{id}",
        serverUrl: "https://api.example.com",
        parameters: [{ name: "id", in: "path" }],
        bodyProperty: null,
        bodyContentType: null,
      },
      ...over,
    }),
  );

const clean = (): ScoreInput => ({
  tools: [def(), pythonTool("run_f")],
  files: [
    { path: "tools.py", content: "import json\n\ndef f():\n    return 1\n" },
  ],
  requirements: [],
  accessKeys: [],
  now: new Date("2026-12-11T00:00:00Z"),
});

const pythonTool = (name: string, extra: Record<string, unknown> = {}) =>
  toolDefinitionSchema.parse({
    name,
    description: "Runs a function from the uploaded Python file.",
    inputSchema: { type: "object", properties: {} },
    executionType: "python",
    authRef: null,
    source: { kind: "python", file: "tools.py", function: "f" },
    ...extra,
  });

describe("M6-D3 the score changes when a scored problem is introduced or fixed", () => {
  test("test_M6_D3_a_clean_server_scores_100_and_an_A", () => {
    const s = scoreServer(clean());
    expect(s.score).toBe(100);
    expect(s.grade).toBe("A");
    expect(s.findings).toEqual([]);
  });

  test("test_M6_D3_no_tools_means_no_score_yet", () => {
    const s = scoreServer({ ...clean(), tools: [], files: [] });
    expect(s.score).toBeNull();
    expect(s.grade).toBeNull();
  });

  // One scored problem per check: [check id, how to introduce it, how to fix it].
  const cases: [
    string,
    (i: ScoreInput) => ScoreInput,
    (i: ScoreInput) => ScoreInput,
  ][] = [
    [
      "input-validation",
      (i) => ({
        ...i,
        tools: [
          pythonTool("run_f"),
          def({
            inputSchema: {
              type: "object",
              properties: { id: { type: "string" } },
              required: ["id"],
            },
          }),
        ],
      }),
      (i) => i,
    ],
    [
      "credential-management",
      (i) => ({
        ...i,
        files: [
          {
            path: "tools.py",
            content: `API_KEY = "sk_live_abcdefgh12345678"\n`,
          },
        ],
      }),
      (i) => i,
    ],
    [
      "sensitive-data-identification",
      (i) => ({
        ...i,
        tools: [
          pythonTool("run_f"),
          def({
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", maxLength: 40 },
                password: { type: "string", maxLength: 40 },
              },
              required: ["id"],
            },
          }),
        ],
      }),
      (i) => i,
    ],
    [
      "external-service-authentication",
      (i) => ({
        ...i,
        tools: [
          pythonTool("run_f"),
          def({
            source: {
              kind: "rest",
              method: "get",
              path: "/items/{id}",
              serverUrl: "http://api.example.com",
              parameters: [{ name: "id", in: "path" }],
              bodyProperty: null,
              bodyContentType: null,
            },
          }),
        ],
      }),
      (i) => i,
    ],
    [
      "secure-coding-practices",
      (i) => ({
        ...i,
        files: [
          {
            path: "tools.py",
            content: "import os\n\ndef f(c):\n    return os.system(c)\n",
          },
        ],
      }),
      (i) => i,
    ],
    [
      "tool-behavior-constraints",
      (i) => ({
        ...i,
        tools: [
          pythonTool("run_f"),
          def({
            inputSchema: {
              type: "object",
              properties: {
                id: { type: "string", maxLength: 40 },
                path: { type: "string", maxLength: 100 },
              },
              required: ["id"],
            },
          }),
        ],
      }),
      (i) => i,
    ],
    [
      "dependency-management",
      (i) => ({
        ...i,
        files: [
          {
            path: "tools.py",
            content: "import requests\n\ndef f():\n    return 1\n",
          },
        ],
      }),
      (i) => i,
    ],
    [
      "api-key-rotation",
      (i) => ({
        ...i,
        accessKeys: [{ createdAt: "2026-06-01T00:00:00Z", revokedAt: null }],
      }),
      (i) => i,
    ],
  ];
  // The fix for each is the matching change to the problem input.
  const fixes: Record<string, (i: ScoreInput) => ScoreInput> = {
    "input-validation": (i) => ({ ...i, tools: clean().tools }),
    "credential-management": (i) => ({ ...i, files: clean().files }),
    "sensitive-data-identification": (i) => ({ ...i, tools: clean().tools }),
    "external-service-authentication": (i) => ({ ...i, tools: clean().tools }),
    "secure-coding-practices": (i) => ({ ...i, files: clean().files }),
    "tool-behavior-constraints": (i) => ({
      ...i,
      tools: [
        pythonTool("run_f"),
        def({
          inputSchema: {
            type: "object",
            properties: {
              id: { type: "string", maxLength: 40 },
              path: { type: "string", maxLength: 100, pattern: "^[a-z/]+$" },
            },
            required: ["id"],
          },
        }),
      ],
    }),
    "dependency-management": (i) => ({
      ...i,
      requirements: ["requests==2.32.3"],
    }),
    "api-key-rotation": (i) => ({
      ...i,
      accessKeys: [
        {
          createdAt: "2026-06-01T00:00:00Z",
          revokedAt: "2026-12-01T00:00:00Z",
        },
      ],
    }),
  };

  test.each(cases.map((c) => [c[0], c[1]] as const))(
    "test_M6_D3_%s_lowers_the_score_and_fixing_it_restores_it",
    (checkId, introduce) => {
      const base = scoreServer(clean());
      const worse = scoreServer(introduce(clean()));
      expect(worse.score).toBeLessThan(base.score!);
      expect(worse.findings.some((f) => f.checkId === checkId)).toBe(true);
      const fixed = scoreServer(fixes[checkId]!(introduce(clean())));
      expect(fixed.score).toBe(100);
      expect(fixed.findings).toEqual([]);
    },
  );

  test("test_M6_D3_the_grade_follows_the_score", () => {
    const expected = (n: number) =>
      n >= 90 ? "A" : n >= 80 ? "B" : n >= 70 ? "C" : n >= 60 ? "D" : "F";
    const loose = def({
      inputSchema: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    });
    const inputs: ScoreInput[] = [
      clean(),
      { ...clean(), tools: [loose] }, // one of five checks fails
      {
        ...clean(),
        tools: [loose],
        files: [{ path: "tools.py", content: "import os\nos.system('x')\n" }],
      },
      {
        ...clean(),
        tools: [
          pythonTool("run_f"),
          def({
            inputSchema: {
              type: "object",
              properties: {
                password: { type: "string" },
                path: { type: "string" },
              },
            },
            source: {
              kind: "rest",
              method: "get",
              path: "/x",
              serverUrl: "http://api.example.com",
              parameters: [],
              bodyProperty: null,
              bodyContentType: null,
            },
          }),
        ],
        files: [{ path: "tools.py", content: "import os\nos.system('x')\n" }],
      },
    ];
    const results = inputs.map((i) => scoreServer(i));
    for (const r of results) expect(r.grade).toBe(expected(r.score!));
    expect(results[0]!.grade).toBe("A");
    expect(results[1]!.score!).toBeLessThan(results[0]!.score!);
    expect(new Set(results.map((r) => r.grade)).size).toBeGreaterThanOrEqual(3);
    // Worse input never scores better.
    const scores = results.map((r) => r.score!);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
  });
});

describe("M6-D4 every lost point links to its checklist item", () => {
  test("test_M6_D4_each_finding_names_its_item_links_to_it_and_says_how_to_fix_it", () => {
    const input: ScoreInput = {
      ...clean(),
      tools: [
        pythonTool("run_f"),
        def({
          inputSchema: {
            type: "object",
            properties: { token: { type: "string" }, path: { type: "string" } },
          },
          source: {
            kind: "rest",
            method: "get",
            path: "/x",
            serverUrl: "http://api.example.com",
            parameters: [],
            bodyProperty: null,
            bodyContentType: null,
          },
        }),
      ],
      files: [
        {
          path: "tools.py",
          content: `import requests, subprocess\nKEY = "ghp_${"a".repeat(36)}"\n`,
        },
      ],
      accessKeys: [{ createdAt: "2026-01-01T00:00:00Z", revokedAt: null }],
    };
    const result = scoreServer(input);
    expect(result.findings.length).toBeGreaterThanOrEqual(7);
    const checks = new Set(result.findings.map((f) => f.checkId));
    expect(checks.size).toBeGreaterThanOrEqual(7);
    for (const f of result.findings) {
      expect(f.item.length).toBeGreaterThan(3);
      expect(f.url).toMatch(
        /^https:\/\/github\.com\/slowmist\/MCP-Security-Checklist#[a-z-]+$/,
      );
      expect(f.fix.length).toBeGreaterThan(10);
      expect(f.points).toBeGreaterThan(0);
      expect(["High", "Medium"]).toContain(f.priority);
    }
    // The lost points add up to what the score lost (rounding aside).
    const lost = result.findings.reduce((n, f) => n + f.points, 0);
    expect(Math.abs(100 - result.score! - lost)).toBeLessThan(1);
  });
});

describe("M6 the score of a stored server", () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  beforeAll(async () => {
    env = await makeEnv();
  }, 60_000);

  test("test_M6_D3_the_score_moves_when_a_tool_is_added_and_fixed", async () => {
    const user = await env.signUpWithWorkspace("score");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "scored",
    });
    expect(
      (await getSecurityScore(env.db, user.caller, server.id)).score,
    ).toBeNull();
    await createTool(env.db, user.caller, server.id, def());
    expect((await getSecurityScore(env.db, user.caller, server.id)).score).toBe(
      100,
    );
    await createTool(
      env.db,
      user.caller,
      server.id,
      def({
        name: "loose",
        inputSchema: {
          type: "object",
          properties: { q: { type: "string" } },
        },
      }),
    );
    const lower = await getSecurityScore(env.db, user.caller, server.id);
    expect(lower.score!).toBeLessThan(100);
    expect(lower.findings[0]!.where).toBe("loose.q");
  });
});

describe("M6-T1 export", () => {
  let env: Awaited<ReturnType<typeof makeEnv>>;
  const PLANTED = "planted-secret-value-1234567890";
  const BASIC_PASSWORD = "planted-basic-password-0987654321";
  let project: Awaited<ReturnType<typeof buildExport>>;
  let serverId = "";

  beforeAll(async () => {
    env = await makeEnv();
    const user = await env.signUpWithWorkspace("export");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "My Export Server!",
    });
    serverId = server.id;
    await createSecret(env.db, user.caller, user.workspaceId, {
      name: "api-bearer",
      secret: { type: "bearer", token: PLANTED },
    });
    await createSecret(env.db, user.caller, user.workspaceId, {
      name: "api-basic",
      secret: {
        type: "basic",
        username: "planted-user-name",
        password: BASIC_PASSWORD,
      },
    });
    await createSecret(env.db, user.caller, user.workspaceId, {
      name: "api-key",
      secret: {
        type: "apiKey",
        name: "X-Api-Key",
        in: "header",
        value: `${PLANTED}-key`,
      },
    });
    for (const [name, auth] of [
      ["check_bearer", "secret:api-bearer"],
      ["check_basic", "secret:api-basic"],
      ["check_key", "secret:api-key"],
    ] as const) {
      await createTool(
        env.db,
        user.caller,
        server.id,
        def({ name, authRef: auth }),
      );
    }
    await importTools(env.db, user.caller, server.id, {
      definitions: [pythonTool("add_numbers")],
      skipped: [],
      warnings: [],
      files: [{ path: "tools.py", content: "def f():\n    return 1\n" }],
    });
    project = await buildExport(env.db, user.caller, server.id);
  }, 60_000);

  test("test_M6_D1_the_project_has_everything_needed_to_start", () => {
    expect(project.slug).toBe("my-export-server");
    expect(Object.keys(project.files).sort()).toEqual(
      [
        ".dockerignore",
        ".env.example",
        ".gitignore",
        "Dockerfile",
        "README.md",
        "package.json",
        "python/__toolsmith_harness__.py",
        "python/tools.py",
        "scrub.js",
        "secrets.json",
        "server.js",
        "tools.json",
      ].sort(),
    );
    const pkg = JSON.parse(project.files["package.json"]!);
    expect(pkg.scripts.start).toBe("node server.js");
    expect(pkg.dependencies["@modelcontextprotocol/sdk"]).toMatch(
      /^\d+\.\d+\.\d+$/,
    );
    expect(pkg.dependencies.ajv).toMatch(/^\d+\.\d+\.\d+$/);
    const tools = JSON.parse(project.files["tools.json"]!);
    expect(tools.tools.map((t: { name: string }) => t.name).sort()).toEqual([
      "add_numbers",
      "check_basic",
      "check_bearer",
      "check_key",
    ]);
    expect(project.files["README.md"]).toContain("npm install");
    expect(project.files["README.md"]).toContain("npm start");
  });

  test("test_M6_D1_each_credential_is_an_environment_variable_named_in_the_documentation", () => {
    const secretsJson = JSON.parse(project.files["secrets.json"]!);
    expect(secretsJson["api-bearer"].env).toEqual({
      token: "TS_SECRET_API_BEARER_TOKEN",
    });
    expect(secretsJson["api-basic"].env).toEqual({
      username: "TS_SECRET_API_BASIC_USERNAME",
      password: "TS_SECRET_API_BASIC_PASSWORD",
    });
    expect(secretsJson["api-key"]).toEqual({
      type: "apiKey",
      meta: { in: "header", name: "X-Api-Key" },
      env: { value: "TS_SECRET_API_KEY_VALUE" },
    });
    const example = project.files[".env.example"]!;
    for (const v of [
      "TS_SECRET_API_BEARER_TOKEN",
      "TS_SECRET_API_BASIC_USERNAME",
      "TS_SECRET_API_BASIC_PASSWORD",
      "TS_SECRET_API_KEY_VALUE",
    ]) {
      expect(example).toContain(`${v}=\n`);
      expect(project.files["README.md"]).toContain(`\`${v}\``);
    }
  });

  test("test_M6_D2_no_exported_file_contains_a_credential_in_any_form", () => {
    const zipped = zipProject(project);
    const unpacked = unzipSync(zipped);
    const everything = [
      ...Object.values(project.files),
      ...Object.values(unpacked).map((b) => strFromU8(b)),
      strFromU8(zipped, true),
    ].join("\n");
    for (const secret of [
      PLANTED,
      `${PLANTED}-key`,
      BASIC_PASSWORD,
      "planted-user-name",
      `planted-user-name:${BASIC_PASSWORD}`,
    ]) {
      for (const form of [
        secret,
        Buffer.from(secret).toString("base64"),
        encodeURIComponent(secret),
        Buffer.from(secret).toString("hex"),
      ]) {
        expect(everything).not.toContain(form);
      }
    }
    expect(
      Object.keys(unpacked).every((p) => p.startsWith("my-export-server/")),
    ).toBe(true);
  });

  test("test_M6_T1_a_python_free_server_exports_no_python_files", async () => {
    const user = await env.signUpWithWorkspace("nopy");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "REST only",
    });
    await createTool(env.db, user.caller, server.id, def());
    const out = await buildExport(env.db, user.caller, server.id);
    expect(Object.keys(out.files).some((f) => f.startsWith("python/"))).toBe(
      false,
    );
    expect(out.files["Dockerfile"]).not.toContain("python3");
    expect(out.files["secrets.json"]).toBe("{}\n");
    expect(serverId).not.toBe(server.id);
  });

  test("test_M6_T1_the_server_program_and_python_harness_are_the_current_ones", async () => {
    const text = await generated();
    expect(readFileSync("src/server/export/template-source.ts", "utf8")).toBe(
      text,
    );
    expect(project.files["server.js"]).toBe(
      readFileSync("export-template/server.js", "utf8"),
    );
    expect(project.files["python/__toolsmith_harness__.py"]).toBe(
      readFileSync("../sandbox/src/toolsmith_sandbox/harness.py", "utf8"),
    );
  });

  test("test_M6_D2_the_exported_scrubber_is_the_apps_own_and_hides_every_spelling", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "scrub-"));
    writeFileSync(join(dir, "scrub.js"), project.files["scrub.js"]!);
    const { needlesFor, scrubAndCut } = await import(join(dir, "scrub.js"));
    const token = "Zx9.v2-PLANTED/bearer+31337~!()";
    const needles = needlesFor({ type: "bearer", token });
    const spellings = [
      token,
      Buffer.from(`Bearer ${token}`).toString("base64"),
      token.replace(/\//g, "\\/"),
      "Zx9.v2-PLANTED%2Fbearer%2B31337~!()",
      "Zx9.v2-PLANTED\\u002Fbearer+31337~!()",
    ];
    for (const spelling of spellings) {
      const out = scrubAndCut(
        `{"echo":"${spelling}"}`,
        needles,
        "[redacted]",
        1024,
        false,
      );
      expect(out.text).toBe('{"echo":"[redacted]"}');
    }
  });
});

describe("M6 score: findings that cannot be fixed, and false alarms", () => {
  test("test_M6_D3_a_file_no_tool_uses_is_not_scored_and_not_exported", async () => {
    const env2 = await makeEnv();
    const user = await env2.signUpWithWorkspace("leftover");
    const server = await createServer(env2.db, user.caller, user.workspaceId, {
      name: "leftover",
    });
    await importTools(env2.db, user.caller, server.id, {
      definitions: [pythonTool("risky")],
      skipped: [],
      warnings: [],
      files: [
        {
          path: "tools.py",
          content: "import os\n\ndef f(c):\n    return os.system(c)\n",
        },
      ],
    });
    await createTool(env2.db, user.caller, server.id, def());
    const bad = await getSecurityScore(env2.db, user.caller, server.id);
    expect(
      bad.findings.some((f) => f.checkId === "secure-coding-practices"),
    ).toBe(true);
    // Remove the Python tool: the leftover file no longer counts or ships.
    const { listTools, removeTool } = await import("../src/server/services");
    const tools = await listTools(env2.db, user.caller, server.id);
    const py = tools.find((t) => t.definition.executionType === "python")!;
    await removeTool(env2.db, user.caller, py.id);
    const after = await getSecurityScore(env2.db, user.caller, server.id);
    expect(after.score).toBe(100);
    const out = await buildExport(env2.db, user.caller, server.id);
    expect(Object.keys(out.files).some((f) => f.startsWith("python/"))).toBe(
      false,
    );
  });

  test("test_M6_D3_a_corrected_file_replaces_one_that_no_active_tool_uses", async () => {
    const env2 = await makeEnv();
    const user = await env2.signUpWithWorkspace("replace");
    const server = await createServer(env2.db, user.caller, user.workspaceId, {
      name: "replace",
    });
    const put = (content: string) =>
      importTools(env2.db, user.caller, server.id, {
        definitions: [pythonTool("risky")],
        skipped: [],
        warnings: [],
        files: [{ path: "tools.py", content }],
      });
    await put("import os\n\ndef f(c):\n    return os.system(c)\n");
    // While the tool is active, the changed file is refused (nothing may change under a tool).
    await expect(put("def f():\n    return 1\n")).rejects.toMatchObject({
      status: 409,
    });
    const { listTools, removeTool } = await import("../src/server/services");
    const py = (await listTools(env2.db, user.caller, server.id))[0]!;
    await removeTool(env2.db, user.caller, py.id);
    // Once no active tool uses it, the corrected file is accepted.
    await put("def f():\n    return 1\n");
    const score = await getSecurityScore(env2.db, user.caller, server.id);
    expect(score.findings).toEqual([]);
  });

  test("test_M6_D3_future_imports_are_the_standard_library_and_format_alone_is_not_a_limit", () => {
    const base = clean();
    const future = scoreServer({
      ...base,
      files: [
        {
          path: "tools.py",
          content:
            "from __future__ import annotations\n\ndef f():\n    return 1\n",
        },
      ],
    });
    expect(future.findings).toEqual([]);
    const formatOnly = scoreServer({
      ...base,
      tools: [
        def({
          inputSchema: {
            type: "object",
            properties: { id: { type: "string", format: "uuid" } },
          },
        }),
        pythonTool("run_f"),
      ],
    });
    expect(
      formatOnly.findings.some((f) => f.checkId === "input-validation"),
    ).toBe(true);
  });

  test("test_M6_D3_a_server_with_no_tools_has_no_score_even_with_access_keys", () => {
    const s = scoreServer({
      ...clean(),
      tools: [],
      files: [],
      accessKeys: [{ createdAt: "2026-12-01T00:00:00Z", revokedAt: null }],
    });
    expect(s.score).toBeNull();
  });

  test("test_M6_D4_the_points_add_up_to_the_points_lost_for_a_large_server", () => {
    const tools = Array.from({ length: 150 }, (_, i) =>
      def({
        name: `tool_${i}`,
        inputSchema: {
          type: "object",
          properties: { id: { type: "string" } },
        },
      }),
    );
    const s = scoreServer({
      ...clean(),
      tools: [...tools, pythonTool("run_f")],
    });
    const lost = s.findings.reduce((n, f) => n + f.points, 0);
    expect(Math.abs(100 - s.score! - lost)).toBeLessThan(0.2);
    const many = scoreServer({
      ...clean(),
      tools: Array.from({ length: 2000 }, (_, i) =>
        def({
          name: `t${i}`,
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
          },
        }),
      ),
    });
    expect(many.findings.every((f) => f.points > 0)).toBe(true);
  });

  test("test_M6_D1_every_way_a_tool_can_import_a_helper_keeps_the_helper", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const helper = {
      path: "pkg/helper.py",
      content: "def twice(x):\n    return 2 * x\n",
    };
    const init = { path: "pkg/__init__.py", content: "" };
    const stray = { path: "leftover.py", content: "import os\n" };
    const tool = (content: string) => ({ path: "pkg/main.py", content });
    const def = [
      {
        source: { kind: "python" as const, file: "pkg/main.py", function: "f" },
      },
    ];
    const forms = [
      "from .helper import twice\n",
      "from . import helper\n",
      "from pkg.helper import twice\n",
      "from pkg import helper\n",
      "import pkg.helper\n",
      "import os; import helper\n",
      "if True: import helper\n",
      "try: import helper\nexcept ImportError: pass\n",
      "import os, \\\n    helper\n",
      'import importlib\nm = importlib.import_module("helper")\n',
      "def f():\n    from .helper import twice\n",
    ];
    for (const form of forms) {
      const used = referencedPythonFiles(def, [
        tool(form),
        helper,
        init,
        stray,
      ]);
      expect(used.has("pkg/helper.py"), form).toBe(true);
      expect(used.has("pkg/__init__.py"), form).toBe(true);
      expect(used.has("leftover.py"), form).toBe(false);
    }
  });

  test("test_M6_F12_the_used_file_rule_is_fast_on_a_large_server", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const files = Array.from({ length: 2000 }, (_, i) => ({
      path: `mod${i}.py`,
      content:
        `import mod${(i + 1) % 2000}\n` + "x = 1  # filler\n".repeat(1500),
    }));
    files.push({ path: "tool.py", content: "import mod0\n" });
    const started = Date.now();
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      files,
    );
    expect(used.size).toBe(2001);
    expect(Date.now() - started).toBeLessThan(3000);
  });

  test("test_M6_F13_a_common_word_in_ordinary_code_does_not_keep_a_leftover_file", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [
        {
          path: "tool.py",
          content: "client = make()\ndata = client.get()\nx = str(data)\n",
        },
        { path: "client.py", content: "" },
        { path: "data.py", content: "" },
        { path: "str.py", content: "" },
      ],
    );
    expect([...used]).toEqual(["tool.py"]);
  });

  test("test_M6_F14_a_helper_named_with_a_hyphen_or_loaded_by_path_is_kept", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [
        {
          path: "tool.py",
          content:
            'import importlib.util\nspec = importlib.util.spec_from_file_location("m", "my-helper.py")\n',
        },
        { path: "my-helper.py", content: "" },
        { path: "other.py", content: "" },
      ],
    );
    expect(used.has("my-helper.py")).toBe(true);
    expect(used.has("other.py")).toBe(false);
  });

  test("test_M6_import_statements_continued_over_lines_keep_every_name", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [
        {
          path: "tool.py",
          content: "from pkg import (\n    alpha,\n    beta,\n)\n",
        },
        { path: "pkg/__init__.py", content: "" },
        { path: "pkg/alpha.py", content: "" },
        { path: "pkg/beta.py", content: "" },
        { path: "pkg/unused.py", content: "" },
      ],
    );
    expect(used.has("pkg/alpha.py")).toBe(true);
    expect(used.has("pkg/beta.py")).toBe(true);
    expect(used.has("pkg/__init__.py")).toBe(true);
  });

  test("test_M6_F16_thousands_of_tiny_files_in_one_package_are_not_quadratic", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const files = Array.from({ length: 20000 }, (_, i) => ({
      path: `pkg/m${i}.py`,
      content: "from pkg import x\n",
    }));
    files.push({ path: "pkg/__init__.py", content: "" });
    files.push({ path: "pkg/x.py", content: "" });
    files.push({ path: "tool.py", content: "from pkg import x\n" });
    const started = Date.now();
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      files,
    );
    expect(Date.now() - started).toBeLessThan(2000);
    // `pkg` alone names the package's __init__, not every file in the folder.
    expect(used.has("pkg/x.py")).toBe(true);
    expect(used.has("pkg/__init__.py")).toBe(true);
    expect(used.has("pkg/m0.py")).toBe(false);
  });

  test("test_M6_F17_a_leftover_in_a_package_named_by_an_absolute_import_is_dropped", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [
        { path: "tool.py", content: "from pkg.helper import twice\n" },
        { path: "pkg/__init__.py", content: "" },
        { path: "pkg/helper.py", content: "" },
        { path: "pkg/leftover.py", content: "" },
      ],
    );
    expect(used.has("pkg/helper.py")).toBe(true);
    expect(used.has("pkg/leftover.py")).toBe(false);
  });

  test("test_M6_F18_an_escaped_quote_or_a_long_string_earlier_on_the_line_does_not_hide_a_name", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const longText = "x".repeat(500);
    for (const line of [
      `importlib.import_module("helper"); msg = "say \\"hi\\""\n`,
      `msg = "say \\"hi\\""; importlib.import_module("helper")\n`,
      `note = "${longText}"; importlib.import_module("helper")\n`,
      `a = 'it\\'s'; b = "helper.py"\n`,
    ]) {
      const used = referencedPythonFiles(
        [{ source: { kind: "python", file: "tool.py", function: "f" } }],
        [
          { path: "tool.py", content: `import importlib\n${line}` },
          { path: "helper.py", content: "" },
        ],
      );
      expect(used.has("helper.py"), line).toBe(true);
    }
  });

  test("test_M6_a_hostile_run_of_quotes_and_backslashes_is_linear", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const hostile = ('"\\' + "'").repeat(200_000) + "\n";
    const started = Date.now();
    referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [{ path: "tool.py", content: hostile }],
    );
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("test_M6_F20_a_server_of_distinct_words_costs_time_not_memory", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    // 12 files of about 1 MB, every word different, each importing the next.
    let counter = 0;
    const words = () => {
      const out: string[] = [];
      for (let i = 0; i < 120_000; i += 1) out.push(`w${(counter += 1)}`);
      return out.join(" ");
    };
    const files = Array.from({ length: 12 }, (_, i) => ({
      path: `big${i}.py`,
      content: `import big${i + 1}\nx = "${words()}"\n`,
    }));
    const before = process.memoryUsage().heapUsed;
    const started = Date.now();
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "big0.py", function: "f" } }],
      files,
    );
    expect(used.size).toBe(12);
    expect(Date.now() - started).toBeLessThan(5000);
    // Words that name no file are not kept: far less than one copy of the text.
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(150_000_000);
  });

  test.each([
    [
      "glob over a named folder",
      'import glob, os\nhere = os.path.dirname(__file__)\nfiles = glob.glob(os.path.join(here, "plugins", "*.py"))\n',
      [
        { path: "plugins/a.py", content: "" },
        { path: "plugins/b.py", content: "" },
      ],
    ],
    [
      "pkgutil.iter_modules over the package",
      "import pkgutil\nimport plugins\nfound = list(pkgutil.iter_modules(plugins.__path__))\n",
      [
        { path: "plugins/__init__.py", content: "" },
        { path: "plugins/a.py", content: "" },
        { path: "plugins/b.py", content: "" },
      ],
    ],
    [
      "a package that lists its own folder",
      "import plugins\n",
      [
        {
          path: "plugins/__init__.py",
          content:
            "import os\nNAMES = [n for n in os.listdir(os.path.dirname(__file__)) if n.endswith('.py')]\n",
        },
        { path: "plugins/a.py", content: "" },
        { path: "plugins/b.py", content: "" },
      ],
    ],
  ])(
    "test_M6_F21_plugin_folders_are_exported_%s",
    async (_name, tool, others) => {
      const { referencedPythonFiles } =
        await import("../src/shared/python-files");
      const files = [{ path: "tool.py", content: tool }, ...others];
      files.push({ path: "elsewhere/leftover.py", content: "" });
      const used = referencedPythonFiles(
        [{ source: { kind: "python", file: "tool.py", function: "f" } }],
        files,
      );
      expect(used.has("plugins/a.py")).toBe(true);
      expect(used.has("plugins/b.py")).toBe(true);
      expect(used.has("elsewhere/leftover.py")).toBe(false);
    },
  );

  test("test_M6_a_dotted_file_name_is_found_by_any_part_of_it", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [
        {
          path: "tool.py",
          content: 'import runpy\nrunpy.run_path("my.helper.py")\n',
        },
        { path: "my.helper.py", content: "" },
        { path: "other.py", content: "" },
      ],
    );
    expect(used.has("my.helper.py")).toBe(true);
    expect(used.has("other.py")).toBe(false);
  });

  test("test_M6_F22_tens_of_thousands_of_files_that_look_in_folders_are_not_quadratic", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const files = Array.from({ length: 40000 }, (_, i) => ({
      path: `pkg/m${i}.py`,
      content: `import glob\nimport m${i + 1}\n`,
    }));
    files.push({ path: "tool.py", content: "import m0\n" });
    const started = Date.now();
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      files,
    );
    expect(Date.now() - started).toBeLessThan(3000);
    expect(used.size).toBeGreaterThan(1);
  });

  test.each([
    [
      "os.walk of the tool's own folder",
      "import os\nfor root, dirs, names in os.walk(os.path.dirname(__file__)):\n    pass\n",
    ],
    [
      "glob with recursive=True",
      'import glob\nfound = glob.glob("**/*.py", recursive=True)\n',
    ],
    [
      "Path.glob with a double star",
      "from pathlib import Path\nfound = list(Path(__file__).parent.glob('**/*.py'))\n",
    ],
  ])("test_M6_F23_%s_keeps_the_files_below", async (_name, tool) => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      [
        { path: "tool.py", content: tool },
        { path: "plugins/a.py", content: "" },
        { path: "plugins/deep/b.py", content: "" },
      ],
    );
    expect(used.has("plugins/a.py")).toBe(true);
    expect(used.has("plugins/deep/b.py")).toBe(true);
  });

  test("test_M6_F24_a_server_of_files_at_the_end_of_deep_separate_folders_does_not_blow_up", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const chain = "a/".repeat(143);
    const files = Array.from({ length: 120000 }, (_, i) => ({
      path: `p${i}/${chain}m.py`,
      content: "x = 1\n",
    }));
    files.push({
      path: "tool.py",
      content:
        "import os\nfor r, d, f in os.walk(os.path.dirname(__file__)):\n    pass\n",
    });
    const before = process.memoryUsage().heapUsed;
    const started = Date.now();
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "tool.py", function: "f" } }],
      files,
    );
    expect(used.size).toBe(120001); // the walking tool keeps everything below it
    expect(Date.now() - started).toBeLessThan(5000);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(600_000_000);
  }, 60_000);

  test("test_M6_F24_package_files_are_found_a_few_levels_up_and_nothing_is_built_per_folder", async () => {
    const { referencedPythonFiles } =
      await import("../src/shared/python-files");
    const used = referencedPythonFiles(
      [{ source: { kind: "python", file: "a/b/c/tool.py", function: "f" } }],
      [
        { path: "a/b/c/tool.py", content: "" },
        { path: "a/__init__.py", content: "" },
        { path: "a/b/__init__.py", content: "" },
        { path: "a/b/c/__init__.py", content: "" },
        { path: "a/b/other.py", content: "" },
      ],
    );
    expect([...used].sort()).toEqual([
      "a/__init__.py",
      "a/b/__init__.py",
      "a/b/c/__init__.py",
      "a/b/c/tool.py",
    ]);
  });
});
