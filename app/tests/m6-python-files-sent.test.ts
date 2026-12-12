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
  test("test_M6_F37_a_server_with_many_files_sends_only_the_files_a_tool_uses", async () => {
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
});
