import { afterEach, describe, expect, test, vi } from "vitest";
import { executePython } from "../src/server/execution/python";
import type { ToolDefinition } from "../src/shared/tool-definition";

const def = {
  name: "add",
  description: "Adds.",
  inputSchema: { type: "object", properties: {} },
  executionType: "python",
  authRef: null,
  source: { kind: "python", file: "tools/add.py", function: "add" },
} as unknown as ToolDefinition;

afterEach(() => vi.unstubAllGlobals());

describe("M6 a Python call sends only the files the tool can load", () => {
  test("test_M6_F37_a_server_over_the_sandbox_limit_sends_only_the_files_a_tool_uses", async () => {
    const files = [
      {
        path: "tools/add.py",
        content: "from helpers import double\n\ndef add():\n    return 1\n",
      },
      { path: "helpers.py", content: "def double(x):\n    return x * 2\n" },
      ...Array.from({ length: 400 }, (_, i) => ({
        path: `other/unrelated_${i}.py`,
        content: "x = 1\n",
      })),
    ];
    let sent: { files: { path: string }[] } | null = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        sent = JSON.parse(init.body);
        return Response.json(
          { error: { code: "stub", message: "stub" } },
          { status: 400 },
        );
      }),
    );
    await executePython(def, {}, files).catch(() => undefined);
    const paths = (sent as unknown as { files: { path: string }[] }).files.map(
      (f) => f.path,
    );
    expect(paths).toContain("tools/add.py");
    expect(paths).toContain("helpers.py");
    expect(paths.length).toBeLessThan(20);
  });

  test("test_M6_F41_a_server_within_the_sandbox_limit_sends_every_file", async () => {
    const files = [
      { path: "tools/add.py", content: "def add():\n    return 1\n" },
      ...Array.from({ length: 50 }, (_, i) => ({
        path: `other/unrelated_${i}.py`,
        content: "x = 1\n",
      })),
    ];
    let count = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: { body: string }) => {
        count = (JSON.parse(init.body) as { files: unknown[] }).files.length;
        return Response.json(
          { error: { code: "stub", message: "stub" } },
          { status: 400 },
        );
      }),
    );
    await executePython(def, {}, files).catch(() => undefined);
    expect(count).toBe(51);
  });

  test("test_M6_F43_a_tool_that_needs_too_many_files_gets_a_clear_refusal", async () => {
    // A file that walks folders is taken to use everything below it.
    const files = [
      {
        path: "tools/add.py",
        content: "import os\n\ndef add():\n    return list(os.walk('.'))\n",
      },
      ...Array.from({ length: 300 }, (_, i) => ({
        path: `tools/more_${i}.py`,
        content: "x = 1\n",
      })),
    ];
    const err = await executePython(def, {}, files).catch((e: unknown) => e);
    expect((err as { code?: string }).code).toBe("too_many_files");
  });
});
