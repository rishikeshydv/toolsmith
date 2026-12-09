import { randomUUID } from "node:crypto";
import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
  vi,
} from "vitest";
import { schema } from "../src/server/db";
import { callTool } from "../src/server/execution/call";
import {
  createSecret,
  listSecrets,
  resolveSecret,
} from "../src/server/secrets-service";
import {
  createServer,
  createTool,
  getTool,
  listRemovedTools,
  listToolVersions,
  listTools,
  listWorkspaceTools,
} from "../src/server/services";
import { makeEnv, restTool, startUpstream } from "./helpers";

let env: Awaited<ReturnType<typeof makeEnv>>;
let upstream: Awaited<ReturnType<typeof startUpstream>>;

beforeAll(async () => {
  env = await makeEnv();
  upstream = await startUpstream();
}, 60_000);
afterAll(() => upstream.close());
afterEach(() => vi.restoreAllMocks());

/** Every way a planted credential could be written down: raw, URL-encoded, base64. */
function variants(plain: string) {
  return [
    plain,
    encodeURIComponent(plain),
    Buffer.from(plain).toString("base64"),
  ];
}

describe("M3-D3 a credential exists only in the vault", () => {
  test("test_M3_D3_planted_secrets_appear_nowhere_in_plaintext", async () => {
    const logged: string[] = [];
    for (const level of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(
          args
            .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
            .join(" "),
        );
      });
    }

    const run = randomUUID();
    const planted = {
      header: `PLANTED-HEADER-${run}`,
      query: `PLANTED-QUERY-${run}`,
      bearer: `PLANTED-BEARER-${run}`,
      user: `planted-user-${run.slice(0, 8)}`,
      pass: `PLANTED-PASS-${run}`,
    };
    const user = await env.signUpWithWorkspace("leak");
    const { caller, workspaceId } = user;
    const server = await createServer(env.db, caller, workspaceId, {
      name: "S",
    });

    const secretInputs = {
      hdr: {
        type: "apiKey",
        name: "X-Api-Key",
        in: "header",
        value: planted.header,
      },
      qry: {
        type: "apiKey",
        name: "api_key",
        in: "query",
        value: planted.query,
      },
      bea: { type: "bearer", token: planted.bearer },
      bas: { type: "basic", username: planted.user, password: planted.pass },
    } as const;
    const everything: unknown[] = [];
    for (const [name, secret] of Object.entries(secretInputs)) {
      everything.push(
        await createSecret(env.db, caller, workspaceId, { name, secret }),
      );
    }

    // Tools that use each secret, including calls to /echo, which hands the credential straight back.
    const toolIds: string[] = [];
    for (const name of Object.keys(secretInputs)) {
      for (const path of ["/echo", "/bearer", "/key-query"]) {
        const tool = await createTool(
          env.db,
          caller,
          server.id,
          restTool(upstream.baseUrl, path, {
            name: `t_${name}_${path.slice(1).replace("-", "_")}`,
            authRef: `secret:${name}`,
          }),
        );
        toolIds.push(tool.id);
        everything.push(tool);
        everything.push(
          await callTool(env.db, caller, tool.id, {}, { allowPrivate: true }),
        );
      }
    }

    // Everything an API response could carry.
    everything.push(
      await listSecrets(env.db, caller, workspaceId),
      await listTools(env.db, caller, server.id),
      await listRemovedTools(env.db, caller, server.id),
      await listWorkspaceTools(env.db, caller, workspaceId),
    );
    for (const id of toolIds) {
      everything.push(
        await getTool(env.db, caller, id),
        await listToolVersions(env.db, caller, id),
      );
    }

    // Errors must not carry credentials either.
    const failures: unknown[] = [];
    for (const attempt of [
      () => callTool(env.db, caller, toolIds[0]!, { arguments: "nope" }),
      () => callTool(env.db, caller, "no-such-tool", {}),
      () =>
        createSecret(env.db, caller, workspaceId, {
          name: "hdr",
          secret: secretInputs.hdr,
        }),
      () =>
        createSecret(env.db, caller, workspaceId, {
          name: "x",
          secret: { type: "bearer", token: planted.bearer.slice(0, 5) },
        }),
    ]) {
      failures.push(
        await attempt().catch((e: unknown) => ({
          message: (e as Error).message,
          json: JSON.stringify(e),
        })),
      );
    }
    everything.push(failures);

    // The echo route really did receive the credential, and what came back was scrubbed.
    const echoed = everything.find(
      (x) =>
        typeof x === "object" &&
        x !== null &&
        "requestUrl" in x &&
        String((x as { requestUrl: string }).requestUrl).includes("/echo"),
    ) as { body: string } | undefined;
    expect(echoed?.body).toContain("[redacted]");

    // Every row of every table in the database.
    const dump: unknown[] = [];
    for (const table of Object.values(schema)) {
      if (is(table, PgTable)) {
        dump.push({
          table: getTableName(table),
          rows: await env.db.select().from(table),
        });
      }
    }

    // Prove the log capture works, so an empty-looking log means "nothing was logged".
    console.error("log-capture-probe");
    const haystacks = {
      "api responses": JSON.stringify(everything),
      "database rows": JSON.stringify(dump),
      "log output": logged.join("\n"),
    };
    expect(haystacks["log output"]).toContain("log-capture-probe");
    for (const [where, text] of Object.entries(haystacks)) {
      expect(text.length).toBeGreaterThan(10); // the search is looking at something
      for (const plain of Object.values(planted)) {
        for (const form of variants(plain)) {
          expect(
            text,
            `"${plain}" (as ${form === plain ? "plain text" : "an encoding"}) found in ${where}`,
          ).not.toContain(form);
        }
      }
      const basicPair = Buffer.from(`${planted.user}:${planted.pass}`).toString(
        "base64",
      );
      expect(text, `basic-auth pair found in ${where}`).not.toContain(
        basicPair,
      );
    }

    // Sanity: the vault itself still hands the real value to the executor.
    const resolved = await resolveSecret(env.db, workspaceId, "secret:bea");
    expect(resolved).toEqual({ type: "bearer", token: planted.bearer });
  });

  test("test_M3_D3_a_ciphertext_copied_onto_another_secret_cannot_be_opened", async () => {
    const a = await env.signUpWithWorkspace("aad");
    for (const name of ["one", "two"]) {
      await createSecret(env.db, a.caller, a.workspaceId, {
        name,
        secret: { type: "bearer", token: `token-for-${name}-123456` },
      });
    }
    const rows = await env.db.select().from(schema.secrets);
    const one = rows.find(
      (r) => r.name === "one" && r.workspaceId === a.workspaceId,
    )!;
    const { eq, and } = await import("drizzle-orm");
    await env.db
      .update(schema.secrets)
      .set({ ciphertext: one.ciphertext, iv: one.iv, tag: one.tag })
      .where(
        and(
          eq(schema.secrets.name, "two"),
          eq(schema.secrets.workspaceId, a.workspaceId),
        ),
      );

    await expect(
      resolveSecret(env.db, a.workspaceId, "secret:two"),
    ).rejects.toThrow();
    // The original is untouched.
    expect(await resolveSecret(env.db, a.workspaceId, "secret:one")).toEqual({
      type: "bearer",
      token: "token-for-one-123456",
    });
  });

  test("test_M3_D3_stored_values_are_ciphertext_not_the_credential", async () => {
    const a = await env.signUpWithWorkspace("ct");
    await createSecret(env.db, a.caller, a.workspaceId, {
      name: "ct",
      secret: { type: "bearer", token: "plain-text-token-9999" },
    });
    const { eq, and } = await import("drizzle-orm");
    const [row] = await env.db
      .select()
      .from(schema.secrets)
      .where(
        and(
          eq(schema.secrets.name, "ct"),
          eq(schema.secrets.workspaceId, a.workspaceId),
        ),
      );
    expect(row!.ciphertext).not.toContain("plain-text-token-9999");
    expect(
      Buffer.from(row!.ciphertext, "base64").toString("utf8"),
    ).not.toContain("plain-text-token-9999");
    expect(row!.iv.length).toBeGreaterThan(0);
    expect(row!.tag.length).toBeGreaterThan(0);
  });
});
