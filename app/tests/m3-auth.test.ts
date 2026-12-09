import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { CREDENTIALS } from "../../scripts/test-upstream.mjs";
import { callTool } from "../src/server/execution/call";
import { AppError } from "../src/server/errors";
import {
  createSecret,
  deleteSecret,
  listSecrets,
  rotateSecret,
} from "../src/server/secrets-service";
import {
  createServer,
  createTool,
  removeTool,
  updateTool,
} from "../src/server/services";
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

// One case per auth type, against a test API that requires exactly that credential.
const CASES = [
  {
    label: "API key in a header",
    route: "/key-header",
    right: {
      type: "apiKey",
      name: "X-Api-Key",
      in: "header",
      value: CREDENTIALS.header,
    },
    wrong: {
      type: "apiKey",
      name: "X-Api-Key",
      in: "header",
      value: "not-the-right-key",
    },
  },
  {
    label: "API key in the query string",
    route: "/key-query",
    right: {
      type: "apiKey",
      name: "api_key",
      in: "query",
      value: CREDENTIALS.query,
    },
    wrong: {
      type: "apiKey",
      name: "api_key",
      in: "query",
      value: "not-the-right-key",
    },
  },
  {
    label: "bearer token",
    route: "/bearer",
    right: { type: "bearer", token: CREDENTIALS.bearer },
    wrong: { type: "bearer", token: "not-the-right-token" },
  },
  {
    label: "basic auth",
    route: "/basic",
    right: {
      type: "basic",
      username: CREDENTIALS.basicUser,
      password: CREDENTIALS.basicPass,
    },
    wrong: {
      type: "basic",
      username: CREDENTIALS.basicUser,
      password: "not-the-right-pass",
    },
  },
] as const;

describe("M3-D2 each auth type works against an API that requires it", () => {
  test.each(CASES)("test_M3_D2_$label", async ({ route, right, wrong }) => {
    const a = await setup("auth");
    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "upstream",
      secret: right,
    });
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      restTool(upstream.baseUrl, route, { authRef: "secret:upstream" }),
    );

    const ok = await callTool(
      env.db,
      a.caller,
      tool.id,
      { arguments: {} },
      local,
    );
    expect(ok.status).toBe(200);
    expect(JSON.parse(ok.body)).toHaveProperty("ok");

    // The wrong credential is refused by the API, so the credential really is what makes it work.
    await rotateSecret(env.db, a.caller, a.workspaceId, "upstream", {
      secret: wrong,
    });
    const bad = await callTool(
      env.db,
      a.caller,
      tool.id,
      { arguments: {} },
      local,
    );
    expect(bad.status).toBe(401);
  });

  test("test_M3_D2_without_a_secret_the_same_call_is_refused", async () => {
    const a = await setup("noauth");
    for (const { route } of CASES) {
      const t = await createTool(
        env.db,
        a.caller,
        a.server.id,
        restTool(upstream.baseUrl, route, {
          name: `t${route.replace(/\W/g, "_")}`,
        }),
      );
      expect((await callTool(env.db, a.caller, t.id, {}, local)).status).toBe(
        401,
      );
    }
  });

  test("test_M3_D2_arguments_reach_the_upstream_correctly", async () => {
    const a = await setup("args");
    const tool = await createTool(env.db, a.caller, a.server.id, {
      ...restTool(upstream.baseUrl, "/items/{id}", { name: "get_item" }),
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string" },
          limit: { type: "array", items: { type: "integer" } },
          tag: { type: "string" },
        },
        required: ["id"],
      },
      source: {
        kind: "rest",
        method: "get",
        path: "/items/{id}",
        serverUrl: upstream.baseUrl,
        parameters: [
          { name: "id", in: "path" },
          { name: "limit", in: "query" },
          { name: "tag", in: "query" },
        ],
        bodyProperty: null,
        bodyContentType: null,
      },
    });
    const r = await callTool(
      env.db,
      a.caller,
      tool.id,
      {
        arguments: { id: "a/b c", limit: [1, 2], tag: "x&y" },
      },
      local,
    );
    expect(JSON.parse(r.body)).toEqual({
      id: "a/b c",
      limit: ["1", "2"],
      tags: ["x&y"],
    });

    const post = await createTool(env.db, a.caller, a.server.id, {
      ...restTool(upstream.baseUrl, "/items", { name: "make_item" }),
      inputSchema: {
        type: "object",
        properties: { body: { type: "object" } },
        required: ["body"],
      },
      source: {
        kind: "rest",
        method: "post",
        path: "/items",
        serverUrl: upstream.baseUrl,
        parameters: [],
        bodyProperty: "body",
        bodyContentType: "application/json",
      },
    });
    const p = await callTool(
      env.db,
      a.caller,
      post.id,
      { arguments: { body: { n: 1 } } },
      local,
    );
    expect(JSON.parse(p.body)).toEqual({
      received: { n: 1 },
      contentType: "application/json",
    });

    // Missing required input is refused before any request is made.
    const missing = await failure(
      callTool(env.db, a.caller, tool.id, { arguments: {} }, local),
    );
    expect(missing.status).toBe(400);
    expect(missing.code).toBe("invalid_arguments");
  });
});

describe("M3 vault rules", () => {
  test("test_M3_secret_values_are_never_returned_and_input_errors_do_not_echo_them", async () => {
    const a = await setup("vault1");
    const created = await createSecret(env.db, a.caller, a.workspaceId, {
      name: "k1",
      secret: { type: "bearer", token: "super-secret-token-value" },
    });
    expect(JSON.stringify(created)).not.toContain("super-secret-token-value");
    expect(Object.keys(created)).not.toContain("secret");

    const err = await failure(
      createSecret(env.db, a.caller, a.workspaceId, {
        name: "k2",
        secret: { type: "bearer", token: "short" },
      }),
    );
    expect(err.status).toBe(400);
    expect(err.message).not.toContain("short");
  });

  test.each([
    [
      "line break in a header value",
      { type: "bearer", token: "abcdefgh\r\nX-Evil: 1" },
    ],
    [
      "space in a key",
      { type: "apiKey", name: "X-Key", in: "header", value: "has space 12345" },
    ],
    [
      "bad header name",
      { type: "apiKey", name: "X Key\r\n", in: "header", value: "abcdefgh12" },
    ],
    [
      "colon in basic username",
      { type: "basic", username: "a:b", password: "abcdefgh12" },
    ],
    ["unknown type", { type: "oauth", token: "abcdefgh12" }],
  ])("test_M3_rejects_%s", async (_label, secret) => {
    const a = await setup("vault2");
    const err = await failure(
      createSecret(env.db, a.caller, a.workspaceId, { name: "bad", secret }),
    );
    expect(err.status).toBe(400);
  });

  test("test_M3_a_tool_can_only_use_a_secret_that_exists_in_its_workspace", async () => {
    const a = await setup("ref1");
    const b = await setup("ref2");
    await createSecret(env.db, b.caller, b.workspaceId, {
      name: "theirs",
      secret: { type: "bearer", token: "other-workspace-token" },
    });
    const own = await failure(
      createTool(
        env.db,
        a.caller,
        a.server.id,
        restTool(upstream.baseUrl, "/bearer", { authRef: "secret:missing" }),
      ),
    );
    expect(own.status).toBe(400);
    expect(own.code).toBe("unknown_secret");
    // A secret from a different workspace does not count.
    const cross = await failure(
      createTool(
        env.db,
        a.caller,
        a.server.id,
        restTool(upstream.baseUrl, "/bearer", { authRef: "secret:theirs" }),
      ),
    );
    expect(cross.code).toBe("unknown_secret");
  });

  test("test_M3_a_secret_in_use_cannot_be_deleted", async () => {
    const a = await setup("del");
    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "used",
      secret: { type: "bearer", token: "used-secret-token" },
    });
    const tool = await createTool(
      env.db,
      a.caller,
      a.server.id,
      restTool(upstream.baseUrl, "/bearer", { authRef: "secret:used" }),
    );
    expect(
      (await listSecrets(env.db, a.caller, a.workspaceId))[0]!.usedBy,
    ).toEqual(["call_upstream"]);
    expect(
      (await failure(deleteSecret(env.db, a.caller, a.workspaceId, "used")))
        .code,
    ).toBe("secret_in_use");

    // A removed tool still points at it, so it stays protected.
    await removeTool(env.db, a.caller, tool.id);
    expect(
      (await failure(deleteSecret(env.db, a.caller, a.workspaceId, "used")))
        .status,
    ).toBe(409);

    // Pointing the tool elsewhere frees it.
    await updateToolBack(a, tool.id);
  });

  async function updateToolBack(
    a: Awaited<ReturnType<typeof setup>>,
    toolId: string,
  ) {
    const { restoreTool } = await import("../src/server/services");
    await restoreTool(env.db, a.caller, toolId);
    await updateTool(
      env.db,
      a.caller,
      toolId,
      restTool(upstream.baseUrl, "/bearer"),
    );
    await deleteSecret(env.db, a.caller, a.workspaceId, "used");
    expect(await listSecrets(env.db, a.caller, a.workspaceId)).toEqual([]);
  }

  test("test_M3_strangers_cannot_see_or_change_a_workspaces_secrets", async () => {
    const a = await setup("own");
    const b = await setup("stranger");
    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "mine",
      secret: { type: "bearer", token: "my-private-token-1" },
    });
    for (const call of [
      () => listSecrets(env.db, b.caller, a.workspaceId),
      () =>
        createSecret(env.db, b.caller, a.workspaceId, {
          name: "x",
          secret: { type: "bearer", token: "stranger-token-1" },
        }),
      () =>
        rotateSecret(env.db, b.caller, a.workspaceId, "mine", {
          secret: { type: "bearer", token: "stranger-token-2" },
        }),
      () => deleteSecret(env.db, b.caller, a.workspaceId, "mine"),
    ]) {
      expect((await failure(call())).status).toBe(404);
    }
  });
});
