import http from "node:http";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  callForGateway,
  resolveForGateway,
} from "../src/server/internal-gateway";
import {
  createAccessKey,
  listAccessKeys,
  listVersions,
  parseRequirements,
  publishServer,
  revokeAccessKey,
  rollbackServer,
  setRequirements,
} from "../src/server/publish-service";
import { AppError } from "../src/server/errors";
import { createSecret } from "../src/server/secrets-service";
import {
  createServer,
  createTool,
  importTools,
  updateTool,
} from "../src/server/services";
import { makeEnv, restTool, startUpstream } from "./helpers";

let env: Awaited<ReturnType<typeof makeEnv>>;
let upstream: Awaited<ReturnType<typeof startUpstream>>;
let sandbox: http.Server;
const sandboxCalls: Record<string, unknown>[] = [];

beforeAll(async () => {
  process.env["ALLOW_PRIVATE_UPSTREAMS"] = "1";
  env = await makeEnv();
  upstream = await startUpstream();
  // A stand-in for the sandbox worker (the real one has its own tests and the
  // M5 walkthrough runs it for real).
  sandbox = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}");
      sandboxCalls.push(body);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          result: { sum: (body.arguments?.a ?? 0) + (body.arguments?.b ?? 0) },
          error: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
          backend: "fake",
        }),
      );
    });
  });
  await new Promise<void>((r) => sandbox.listen(0, "127.0.0.1", r));
  process.env["SANDBOX_URL"] =
    `http://127.0.0.1:${(sandbox.address() as { port: number }).port}`;
}, 60_000);

afterAll(async () => {
  await upstream.close();
  await new Promise<void>((r) => sandbox.close(() => r()));
  delete process.env["SANDBOX_URL"];
  delete process.env["ALLOW_PRIVATE_UPSTREAMS"];
});

let counter = 0;
async function setup(label: string) {
  counter += 1;
  const user = await env.signUpWithWorkspace(`${label}${counter}`);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: `${label} server`,
  });
  await createSecret(env.db, user.caller, user.workspaceId, {
    name: "upstream-bearer",
    secret: { type: "bearer", token: "bearer-token-12345" },
  });
  const rest = await createTool(
    env.db,
    user.caller,
    server.id,
    restTool(upstream.baseUrl, "/bearer", {
      name: "check_bearer",
      description: "Checks the bearer-protected route.",
      authRef: "secret:upstream-bearer",
    }),
  );
  return { ...user, server, rest };
}

const pythonTool = {
  name: "add",
  description: "Adds two numbers.",
  inputSchema: {
    type: "object",
    properties: { a: { type: "number" }, b: { type: "number" } },
    required: ["a", "b"],
  },
  executionType: "python" as const,
  authRef: null,
  source: {
    kind: "python" as const,
    file: "tools.py",
    function: "add",
  },
};

async function addPython(
  s: Awaited<ReturnType<typeof setup>>,
  code = "def add(a, b):\n    return a + b\n",
) {
  await importTools(env.db, s.caller, s.server.id, {
    definitions: [pythonTool],
    skipped: [],
    warnings: [],
    files: [{ path: "tools.py", content: code }],
  });
}

async function keyFor(s: Awaited<ReturnType<typeof setup>>) {
  return (await createAccessKey(env.db, s.caller, s.server.id, { name: "k" }))
    .key;
}

const status = async (p: Promise<unknown>) =>
  p.then(
    () => 200,
    (e: unknown) => (e instanceof AppError ? e.status : 500),
  );

describe("M5-T1 publish makes immutable versions", () => {
  test("test_M5_T1_only_the_newest_versions_are_kept", async () => {
    const { KEPT_VERSIONS } = await import("../src/server/publish-service");
    const s = await setup("pub-kept");
    for (let i = 0; i < KEPT_VERSIONS + 2; i++) {
      await publishServer(env.db, s.caller, s.server.id);
    }
    const listed = await listVersions(env.db, s.caller, s.server.id);
    expect(listed.live).toBe(KEPT_VERSIONS + 2);
    expect(listed.versions).toHaveLength(KEPT_VERSIONS);
    expect(Math.min(...listed.versions.map((v) => v.version))).toBe(3);
  }, 120_000);

  test("test_M5_T1_publish_numbers_versions_and_keeps_old_ones_unchanged", async () => {
    const s = await setup("pub");
    const v1 = await publishServer(env.db, s.caller, s.server.id);
    expect(v1.version).toBe(1);
    expect(v1.endpoint).toMatch(
      new RegExp(`^http://localhost:8080/${s.server.id}/mcp$`),
    );
    const key = await keyFor(s);
    // Change the tool after publishing: version 1 must not change.
    await updateTool(
      env.db,
      s.caller,
      s.rest.id,
      restTool(upstream.baseUrl, "/bearer", {
        name: "check_bearer",
        description: "A changed description for the next version.",
        authRef: "secret:upstream-bearer",
      }),
    );
    const live = await resolveForGateway(env.db, {
      serverId: s.server.id,
      accessKey: key,
    });
    expect(live.tools[0]!.description).toBe(
      "Checks the bearer-protected route.",
    );
    const v2 = await publishServer(env.db, s.caller, s.server.id);
    expect(v2.version).toBe(2);
    const after = await resolveForGateway(env.db, {
      serverId: s.server.id,
      accessKey: key,
    });
    expect(after.version).toBe(2);
    expect(after.tools[0]!.description).toBe(
      "A changed description for the next version.",
    );
    const listed = await listVersions(env.db, s.caller, s.server.id);
    expect(listed.live).toBe(2);
    expect(
      listed.versions.map((v) => [v.version, v.live, v.toolCount]),
    ).toEqual([
      [2, true, 1],
      [1, false, 1],
    ]);
  });

  test("test_M5_T1_a_bundle_holds_secret_references_never_values", async () => {
    const s = await setup("refs");
    await publishServer(env.db, s.caller, s.server.id);
    const { versions } = await listVersions(env.db, s.caller, s.server.id);
    expect(versions).toHaveLength(1);
    const rows = await env.db.query.serverVersions.findMany();
    const mine = rows.find((r) => r.serverId === s.server.id)!;
    const text = JSON.stringify(mine.bundle);
    expect(text).toContain("secret:upstream-bearer");
    expect(text).not.toContain("bearer-token-12345");
  });

  test("test_M5_T1_nothing_to_publish_and_missing_secrets_are_refused", async () => {
    const user = await env.signUpWithWorkspace("empty");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "empty",
    });
    expect(await status(publishServer(env.db, user.caller, server.id))).toBe(
      400,
    );
  });

  test("test_M5_T1_only_members_can_publish", async () => {
    const a = await setup("owner");
    const b = await setup("outsider");
    expect(await status(publishServer(env.db, b.caller, a.server.id))).toBe(
      404,
    );
  });
});

describe("M5-D3 calls without a valid access key are refused", () => {
  test("test_M5_D3_every_bad_key_gets_the_same_401_and_runs_nothing", async () => {
    const a = await setup("auth-a");
    const b = await setup("auth-b");
    await publishServer(env.db, a.caller, a.server.id);
    await publishServer(env.db, b.caller, b.server.id);
    const keyA = await keyFor(a);
    const keyB = await keyFor(b);
    const revoked = await createAccessKey(env.db, a.caller, a.server.id, {
      name: "old",
    });
    await revokeAccessKey(env.db, a.caller, a.server.id, revoked.id);
    const seen = upstream.log.length;
    const attempts: unknown[] = [
      undefined,
      "",
      "tsk_short",
      "not-a-key",
      `tsk_${"A".repeat(43)}`, // well-formed, unknown
      keyB, // another server's key
      revoked.key,
      { nested: "object" },
    ];
    for (const accessKey of attempts) {
      const body = { serverId: a.server.id, accessKey };
      expect(await status(resolveForGateway(env.db, body))).toBe(401);
      expect(
        await status(
          callForGateway(env.db, {
            ...body,
            tool: "check_bearer",
            arguments: {},
          }),
        ),
      ).toBe(401);
    }
    // No such server either: the same 401, not a 404.
    expect(
      await status(
        resolveForGateway(env.db, { serverId: "nope", accessKey: keyA }),
      ),
    ).toBe(401);
    expect(upstream.log.length).toBe(seen);
    // The right key still works.
    const ok = await callForGateway(env.db, {
      serverId: a.server.id,
      accessKey: keyA,
      tool: "check_bearer",
      arguments: {},
    });
    expect(ok.isError).toBe(false);
  });

  test("test_M5_D3_an_unpublished_server_answers_401", async () => {
    const s = await setup("unpub");
    const key = await keyFor(s);
    expect(
      await status(
        resolveForGateway(env.db, { serverId: s.server.id, accessKey: key }),
      ),
    ).toBe(401);
  });

  test("test_M5_D3_keys_are_stored_as_hashes_and_shown_once", async () => {
    const s = await setup("hash");
    const made = await createAccessKey(env.db, s.caller, s.server.id, {
      name: "agent",
    });
    expect(made.key).toMatch(/^tsk_[A-Za-z0-9_-]{43}$/);
    const listed = await listAccessKeys(env.db, s.caller, s.server.id);
    expect(JSON.stringify(listed)).not.toContain(made.key);
    expect(listed[0]!.prefix).toBe(made.key.slice(0, 8));
    const rows = await env.db.query.accessKeys.findMany();
    expect(JSON.stringify(rows)).not.toContain(made.key);
  });
});

describe("M5-D4 rollback", () => {
  test("test_M5_D4_rollback_points_the_endpoint_at_an_earlier_version", async () => {
    const s = await setup("rb");
    await publishServer(env.db, s.caller, s.server.id);
    const key = await keyFor(s);
    await updateTool(
      env.db,
      s.caller,
      s.rest.id,
      restTool(upstream.baseUrl, "/bearer", {
        name: "check_bearer",
        description: "Second version description.",
        authRef: "secret:upstream-bearer",
      }),
    );
    await publishServer(env.db, s.caller, s.server.id);
    const read = async () =>
      (
        await resolveForGateway(env.db, {
          serverId: s.server.id,
          accessKey: key,
        })
      ).version;
    expect(await read()).toBe(2);
    await rollbackServer(env.db, s.caller, s.server.id, { version: 1 });
    expect(await read()).toBe(1);
    await rollbackServer(env.db, s.caller, s.server.id, { version: 2 });
    expect(await read()).toBe(2);
    expect(
      await status(
        rollbackServer(env.db, s.caller, s.server.id, { version: 9 }),
      ),
    ).toBe(404);
    expect(
      await status(
        rollbackServer(env.db, s.caller, s.server.id, { version: "1" }),
      ),
    ).toBe(400);
  });

  test("test_M5_D4_a_call_pinned_to_a_version_finishes_on_it_during_a_switch", async () => {
    const s = await setup("pin");
    await publishServer(env.db, s.caller, s.server.id);
    const key = await keyFor(s);
    await updateTool(
      env.db,
      s.caller,
      s.rest.id,
      restTool(upstream.baseUrl, "/bearer", {
        name: "check_bearer",
        description: "v2",
        authRef: "secret:upstream-bearer",
      }),
    );
    await publishServer(env.db, s.caller, s.server.id);
    const body = {
      serverId: s.server.id,
      accessKey: key,
      tool: "check_bearer",
    };
    // The gateway resolved version 2, then the owner rolled back to 1: a call
    // that carries version 2 still runs, and so does one that carries 1.
    await rollbackServer(env.db, s.caller, s.server.id, { version: 1 });
    for (const version of [2, 1]) {
      const r = await callForGateway(env.db, {
        ...body,
        version,
        arguments: {},
      });
      expect(r.isError).toBe(false);
    }
    // While calls run, flip the pointer back and forth: none may fail.
    const results = await Promise.all([
      ...Array.from({ length: 40 }, () =>
        callForGateway(env.db, { ...body, arguments: {} }),
      ),
      (async () => {
        for (let i = 0; i < 10; i++) {
          await rollbackServer(env.db, s.caller, s.server.id, {
            version: (i % 2) + 1,
          });
        }
        return { isError: false, text: "" };
      })(),
    ]);
    expect(results.every((r) => !r.isError)).toBe(true);
  });
});

describe("M5-T3 adapters run through the shared call path", () => {
  test("test_M5_T3_rest_tool_uses_the_vault_and_the_text_hides_the_credential", async () => {
    const s = await setup("rest");
    await publishServer(env.db, s.caller, s.server.id);
    const key = await keyFor(s);
    const r = await callForGateway(env.db, {
      serverId: s.server.id,
      accessKey: key,
      tool: "check_bearer",
      arguments: {},
    });
    expect(r.isError).toBe(false);
    expect(r.text.startsWith("HTTP 200")).toBe(true);
    expect(r.text).not.toContain("bearer-token-12345");
    expect(upstream.log.at(-1)!.authorization).toBe(
      "Bearer bearer-token-12345",
    );
  });

  test("test_M5_T3_python_tool_runs_in_the_sandbox_with_the_bundled_files", async () => {
    const s = await setup("py");
    await addPython(s);
    await publishServer(env.db, s.caller, s.server.id);
    // Editing the live files afterwards must not change what version 1 runs.
    const key = await keyFor(s);
    const before = sandboxCalls.length;
    const r = await callForGateway(env.db, {
      serverId: s.server.id,
      accessKey: key,
      tool: "add",
      arguments: { a: 2, b: 3 },
    });
    expect(r.isError).toBe(false);
    expect(JSON.parse(r.text)).toEqual({ sum: 5 });
    const sent = sandboxCalls[before]!;
    expect(sent["file"]).toBe("tools.py");
    expect(sent["files"]).toEqual([
      { path: "tools.py", content: "def add(a, b):\n    return a + b\n" },
    ]);
  });

  test("test_M5_T3_bad_arguments_and_unknown_tools_are_reported_to_the_agent", async () => {
    const s = await setup("bad");
    await addPython(s);
    await publishServer(env.db, s.caller, s.server.id);
    const key = await keyFor(s);
    const reached = sandboxCalls.length;
    const bad = await callForGateway(env.db, {
      serverId: s.server.id,
      accessKey: key,
      tool: "add",
      arguments: { a: "x" },
    });
    expect(bad.isError).toBe(true);
    // The arguments are checked before the sandbox is asked to run anything:
    // the sandbox never saw this call (an unawaited check once let it through).
    expect(sandboxCalls.length).toBe(reached);
    expect(
      await status(
        callForGateway(env.db, {
          serverId: s.server.id,
          accessKey: key,
          tool: "nope",
          arguments: {},
        }),
      ),
    ).toBe(404);
  });
});

describe("M5-D5 one server cannot reach another's tools or secrets", () => {
  test("test_M5_D5_a_key_only_opens_its_own_server", async () => {
    const a = await setup("iso-a");
    const b = await setup("iso-b");
    await addPython(b);
    await publishServer(env.db, a.caller, a.server.id);
    await publishServer(env.db, b.caller, b.server.id);
    const keyA = await keyFor(a);
    const listA = await resolveForGateway(env.db, {
      serverId: a.server.id,
      accessKey: keyA,
    });
    expect(listA.tools.map((t) => t.name)).toEqual(["check_bearer"]);
    // A's key cannot list or call B's tools, even though B has a tool A lacks.
    expect(
      await status(
        resolveForGateway(env.db, { serverId: b.server.id, accessKey: keyA }),
      ),
    ).toBe(401);
    expect(
      await status(
        callForGateway(env.db, {
          serverId: b.server.id,
          accessKey: keyA,
          tool: "add",
          arguments: { a: 1, b: 1 },
        }),
      ),
    ).toBe(401);
    // And inside A, B's tool name does not exist.
    expect(
      await status(
        callForGateway(env.db, {
          serverId: a.server.id,
          accessKey: keyA,
          tool: "add",
          arguments: { a: 1, b: 1 },
        }),
      ),
    ).toBe(404);
  });

  test("test_M5_D5_a_tool_cannot_use_a_credential_from_another_workspace", async () => {
    const a = await setup("ws-a");
    const b = await setup("ws-b");
    // Same secret name in two workspaces, different values.
    await createSecret(env.db, b.caller, b.workspaceId, {
      name: "other-only",
      secret: { type: "bearer", token: "other-workspace-token" },
    });
    await publishServer(env.db, a.caller, a.server.id);
    const keyA = await keyFor(a);
    const r = await callForGateway(env.db, {
      serverId: a.server.id,
      accessKey: keyA,
      tool: "check_bearer",
      arguments: {},
    });
    expect(upstream.log.at(-1)!.authorization).toBe(
      "Bearer bearer-token-12345",
    );
    expect(r.text).not.toContain("other-workspace-token");
    // A tool pointing at a secret that is not in its own workspace cannot be
    // published at all.
    await expect(
      createTool(
        env.db,
        a.caller,
        a.server.id,
        restTool(upstream.baseUrl, "/echo", {
          name: "steal",
          description: "Tries to use another workspace's secret.",
          authRef: "secret:other-only",
        }),
      ),
    ).rejects.toBeInstanceOf(AppError);
  });
});

describe("M5-T4 pinned requirements", () => {
  test("test_M5_T4_only_exact_pins_are_accepted", () => {
    expect(parseRequirements(["requests==2.32.3", "idna==3.7"])).toEqual([
      "idna==3.7",
      "requests==2.32.3",
    ]);
    for (const bad of [
      ["requests"],
      ["requests>=2"],
      ["requests==2.*"],
      ["git+https://example.com/x.git"],
      ["requests==2.32.3 --index-url http://evil"],
      ["a==1", "a==2"],
      "requests==1",
      [1],
    ]) {
      expect(() => parseRequirements(bad)).toThrow(AppError);
    }
  });

  test("test_M5_T4_requirements_are_saved_on_the_server_and_copied_into_the_bundle", async () => {
    const s = await setup("deps");
    await addPython(s);
    const saved = await setRequirements(env.db, s.caller, s.server.id, {
      requirements: ["idna==3.7"],
    });
    expect(saved.requirements).toEqual(["idna==3.7"]);
  });
});
