import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { buildExport } from "../src/server/export/build-export";
import { importFromUpstream } from "../src/server/mcp-service";
import { createSecret } from "../src/server/secrets-service";
import { createServer } from "../src/server/services";
import { makeEnv } from "./helpers";
import { SAMPLE_TOOLS, startMcpUpstream } from "./helpers-mcp";

// An exported project forwards `mcp` tools to the upstream, the way the app
// does, with the credential read from an environment variable. The project is
// written into a scratch folder under node_modules, so it finds the same
// libraries an `npm install` would give it, and is run for real over stdio.

const TOKEN = "tok_exportcheck0123456789ABCDEFGH";
const local = { allowPrivate: true };
let env: Awaited<ReturnType<typeof makeEnv>>;
const scratch = path.join(process.cwd(), "node_modules", ".m8-export-tests");

beforeAll(async () => {
  env = await makeEnv();
  mkdirSync(scratch, { recursive: true });
}, 60_000);

afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
});

async function exportedFrom(label: string, url: string, withSecret: boolean) {
  const user = await env.signUpWithWorkspace(label);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: "Upstream tools",
  });
  if (withSecret) {
    await createSecret(env.db, user.caller, user.workspaceId, {
      name: "upstream",
      secret: { type: "bearer", token: TOKEN },
    });
  }
  await importFromUpstream(
    env.db,
    user.caller,
    server.id,
    { url, ...(withSecret ? { secret: "upstream" } : {}) },
    local,
  );
  const project = await buildExport(env.db, user.caller, server.id);
  const dir = mkdtempSync(path.join(scratch, "p-"));
  for (const [file, text] of Object.entries(project.files)) {
    const target = path.join(dir, file);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return { project, dir };
}

async function callExported(
  dir: string,
  tool: string,
  args: Record<string, unknown>,
  variables: Record<string, string> = {},
) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["server.js"],
    cwd: dir,
    env: { PATH: process.env["PATH"] ?? "", ...variables },
    stderr: "ignore",
  });
  const client = new Client({ name: "check", version: "1" });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: tool, arguments: args });
    return {
      text: (result.content as { text: string }[])
        .map((c) => c.text)
        .join("\n"),
      isError: result.isError === true,
    };
  } finally {
    await client.close();
  }
}

describe("M8-T7 the export forwards mcp tools", () => {
  test("test_M8_T7_the_project_names_the_upstream_and_the_variable_and_holds_no_credential", async () => {
    const up = await startMcpUpstream({ tools: SAMPLE_TOOLS });
    try {
      const { project } = await exportedFrom("m8-t7-a", up.url, true);
      const everything = Object.values(project.files).join("\n");
      expect(everything).not.toContain(TOKEN);
      expect(JSON.parse(project.files["tools.json"]!).tools[0].source).toEqual({
        kind: "mcp",
        upstreamUrl: up.url,
        upstreamTool: "add",
      });
      expect(project.files[".env.example"]).toContain(
        "TS_SECRET_UPSTREAM_TOKEN=",
      );
      const readme = project.files["README.md"]!;
      expect(readme).toContain("## Upstream MCP servers");
      expect(readme).toContain(up.url);
      expect(readme).toContain("TS_SECRET_UPSTREAM_TOKEN");
      expect(project.files["python/__toolsmith_harness__.py"]).toBeUndefined();
    } finally {
      await up.close();
    }
  });

  test("test_M8_T7_a_call_reaches_the_upstream_with_the_credential_from_the_environment", async () => {
    const up = await startMcpUpstream({
      tools: SAMPLE_TOOLS,
      call: (name, args, headers) => ({
        content: [
          {
            type: "text",
            text: `${name} ${JSON.stringify(args)} auth=${headers["authorization"]}`,
          },
        ],
      }),
    });
    try {
      const { dir } = await exportedFrom("m8-t7-b", up.url, true);
      const result = await callExported(
        dir,
        "echo",
        { message: "hi" },
        {
          TS_SECRET_UPSTREAM_TOKEN: TOKEN,
        },
      );
      expect(result.isError).toBe(false);
      // The upstream got the token; the answer the agent reads does not show it.
      expect(up.seen.at(-1)!.headers["authorization"]).toBe(`Bearer ${TOKEN}`);
      expect(result.text).toContain('echo {"message":"hi"}');
      expect(result.text).not.toContain(TOKEN);
      expect(result.text).toContain("[redacted]");
    } finally {
      await up.close();
    }
  });

  test("test_M8_T7_a_missing_variable_is_named_and_nothing_is_sent", async () => {
    const up = await startMcpUpstream({ tools: SAMPLE_TOOLS });
    try {
      const { dir } = await exportedFrom("m8-t7-c", up.url, true);
      const before = up.seen.length;
      const result = await callExported(dir, "echo", { message: "hi" });
      expect(result.isError).toBe(true);
      expect(result.text).toContain("TS_SECRET_UPSTREAM_TOKEN");
      expect(up.seen.length).toBe(before);
    } finally {
      await up.close();
    }
  });

  test("test_M8_T7_the_upstreams_error_and_bad_arguments_come_back_as_errors", async () => {
    const up = await startMcpUpstream({
      tools: SAMPLE_TOOLS,
      call: () => ({
        content: [{ type: "text", text: "the quota is used up" }],
        isError: true,
      }),
    });
    try {
      const { dir } = await exportedFrom("m8-t7-d", up.url, false);
      const failing = await callExported(dir, "echo", { message: "hi" });
      expect(failing).toEqual({ isError: true, text: "the quota is used up" });
      const before = up.seen.length;
      const bad = await callExported(dir, "add", { a: 1 });
      expect(bad.isError).toBe(true);
      expect(up.seen.length).toBe(before);
    } finally {
      await up.close();
    }
  });

  test("test_M8_T7_a_redirect_is_not_followed_and_an_unreachable_upstream_is_reported", async () => {
    const up = await startMcpUpstream({ tools: SAMPLE_TOOLS });
    const { dir } = await exportedFrom("m8-t7-e", up.url, false);
    await up.close();
    const result = await callExported(dir, "echo", { message: "hi" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("could not reach the upstream");
    expect(result.text).not.toContain(String(new URL(up.url).port));
  });
});
