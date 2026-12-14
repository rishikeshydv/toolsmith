import http from "node:http";
import Anthropic from "@anthropic-ai/sdk";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from "vitest";
import { AppError } from "../src/server/errors";
import type { ParsedImport } from "../src/server/importers/report";
import { publishServer } from "../src/server/publish-service";
import { createServer, importTools, listTools } from "../src/server/services";
import {
  importWithSuggestions,
  updateWorkspaceSettings,
} from "../src/server/suggestions-service";
import { makeEnv } from "./helpers";

// The seam: the import request. The importer's answer is written by hand (the
// importer has its own tests), the model is a stand-in HTTP server, and every
// assertion is about what a person can see: the tool list, the import report,
// publishing, and what the stand-in was sent.

let env: Awaited<ReturnType<typeof makeEnv>>;
let model: http.Server;
let client: Anthropic;
const requests: { model: string; system: string; user: string }[] = [];
/** What the stand-in answers next; a function so a test can compute it. */
let reply: (body: { user: string }) => {
  status: number;
  text: string;
} = () => ({
  status: 200,
  text: "{}",
});

beforeAll(async () => {
  env = await makeEnv();
  model = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const user = body.messages[0].content as string;
      requests.push({ model: body.model, system: body.system, user });
      const { status, text } = reply({ user });
      res.writeHead(status, { "content-type": "application/json" });
      res.end(
        status === 200
          ? JSON.stringify({
              id: "msg_fake",
              type: "message",
              role: "assistant",
              model: body.model,
              content: [{ type: "text", text }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 10 },
            })
          : JSON.stringify({
              type: "error",
              error: { type: "api_error", message: text },
            }),
      );
    });
  });
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  client = new Anthropic({
    apiKey: "test-key-not-real",
    baseURL: `http://127.0.0.1:${(model.address() as { port: number }).port}`,
    maxRetries: 0,
  });
}, 60_000);

afterAll(() => {
  model.close();
});

beforeEach(() => {
  requests.length = 0;
  reply = () => ({ status: 200, text: "{}" });
});

const NOTES_SOURCE =
  "import os\n\ndef _read_note(name: str, limit: int = 10) -> str:\n    return name\n";

/** What the importer answers for NOTES_SOURCE: the function is skipped as private. */
function privateAnalysis(): ParsedImport {
  return {
    definitions: [],
    skipped: [
      {
        item: "notes.py::_read_note",
        reason: "private (name starts with an underscore)",
      },
    ],
    warnings: [],
    files: [{ path: "notes.py", content: NOTES_SOURCE }],
    candidates: [
      {
        item: "notes.py::_read_note",
        kind: "private",
        unknown: [],
        source:
          "def _read_note(name: str, limit: int = 10) -> str:\n    return name\n",
        imports: "import os",
        draft: {
          name: "read_note",
          description: "Calls _read_note.",
          inputSchema: {
            type: "object",
            properties: {
              name: { type: "string" },
              limit: { type: "integer", default: 10 },
            },
            required: ["name"],
          },
          executionType: "python",
          authRef: null,
          source: { kind: "python", file: "notes.py", function: "_read_note" },
        },
      },
    ],
  };
}

const answer = (suggestions: unknown[]) => ({
  status: 200,
  text: JSON.stringify({ suggestions }),
});

async function newServer(label: string, enabled: boolean) {
  const user = await env.signUpWithWorkspace(label);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: "Notes",
  });
  if (enabled) {
    await updateWorkspaceSettings(env.db, user.caller, user.workspaceId, {
      suggestionsEnabled: true,
    });
  }
  return { ...user, server };
}

const all = (c: { caller: never; server: { id: string } }) =>
  listTools(env.db, c.caller, c.server.id, { includeSuggested: true });

describe("M7-T2 a private function becomes a suggested tool", () => {
  test("test_M7_T2_a_private_function_is_suggested_with_the_signatures_parameters", async () => {
    const c = await newServer("m7-t2-a", true);
    reply = () =>
      answer([
        {
          function: "_read_note",
          description: "Reads one note by name and returns its text.",
          parameters: { name: "The note's name.", limit: "Most characters." },
          types: {},
          risk: "Reads a note by name; writes nothing.",
        },
      ]);
    const report = await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      privateAnalysis(),
      { client },
    );

    expect(report.created).toEqual([]);
    expect(report.suggested.map((s) => s.name)).toEqual(["read_note"]);

    const [tool] = await listTools(env.db, c.caller, c.server.id, {
      includeSuggested: true,
    });
    expect(tool!.definition.name).toBe("read_note");
    expect(tool!.definition.description).toBe(
      "Reads one note by name and returns its text.",
    );
    expect(tool!.suggestion).toEqual({
      note: "Reads a note by name; writes nothing.",
    });
    // The signature decides the parameters; the model only described them.
    const schema = tool!.definition.inputSchema as {
      properties: Record<
        string,
        { type: string; description?: string; default?: number }
      >;
      required: string[];
    };
    expect(Object.keys(schema.properties)).toEqual(["name", "limit"]);
    expect(schema.properties["name"]!.description).toBe("The note's name.");
    expect(schema.properties["limit"]!.default).toBe(10);
    expect(schema.required).toEqual(["name"]);
    expect(tool!.definition.source).toEqual({
      kind: "python",
      file: "notes.py",
      function: "_read_note",
    });
    // The server keeps the file the tool calls.
    const rows = await env.db.query.serverFiles.findMany({
      where: (f, { eq }) => eq(f.serverId, c.server.id),
    });
    expect(rows.map((f) => f.path)).toEqual(["notes.py"]);
  });

  test("test_M7_T2_a_suggested_tool_is_not_in_the_ordinary_tool_list", async () => {
    const c = await newServer("m7-t2-b", true);
    reply = () =>
      answer([
        {
          function: "_read_note",
          description: "Reads a note.",
          parameters: {},
          types: {},
          risk: "none",
        },
      ]);
    await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      privateAnalysis(),
      { client },
    );
    expect(await listTools(env.db, c.caller, c.server.id)).toEqual([]);
  });

  test("test_M7_T2_publishing_is_refused_while_a_suggestion_waits", async () => {
    const c = await newServer("m7-t2-c", true);
    reply = () =>
      answer([
        {
          function: "_read_note",
          description: "Reads a note.",
          parameters: {},
          types: {},
          risk: "none",
        },
      ]);
    // An ordinary tool exists too, so only the waiting suggestion can stop it.
    await importTools(env.db, c.caller, c.server.id, {
      definitions: [
        {
          name: "plain",
          description: "A plain tool.",
          inputSchema: { type: "object", properties: {} },
          executionType: "python",
          authRef: null,
          source: { kind: "python", file: "notes.py", function: "plain" },
        },
      ],
      skipped: [],
      warnings: [],
      files: [{ path: "notes.py", content: NOTES_SOURCE }],
    });
    await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      privateAnalysis(),
      { client },
    );
    const error = await publishServer(env.db, c.caller, c.server.id).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(AppError);
    expect((error as AppError).code).toBe("suggestions_pending");
  });

  test("test_M7_T2_a_workspace_that_has_not_opted_in_gets_no_suggestions", async () => {
    const c = await newServer("m7-t2-d", false);
    const report = await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      privateAnalysis(),
      { client },
    );
    expect(report.suggested).toEqual([]);
    expect(requests).toHaveLength(0);
    expect(await all(c as never)).toEqual([]);
  });

  test("test_M7_T2_the_model_is_asked_with_the_function_source_and_its_imports", async () => {
    const c = await newServer("m7-t2-e", true);
    await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      privateAnalysis(),
      { client },
    );
    expect(requests).toHaveLength(1);
    expect(requests[0]!.model).toBe("claude-haiku-5-5");
    expect(requests[0]!.user).toContain("def _read_note(name: str");
    expect(requests[0]!.user).toContain("import os");
  });
});

/** What the importer answers for a public function with one untyped parameter. */
function untypedAnalysis(): ParsedImport {
  const source = "def fetch(url, retries: int = 3):\n    return url\n";
  return {
    definitions: [],
    skipped: [
      { item: "net.py::fetch", reason: "parameter 'url' has no type hint" },
    ],
    warnings: [],
    files: [{ path: "net.py", content: source }],
    candidates: [
      {
        item: "net.py::fetch",
        kind: "unmapped",
        unknown: ["url"],
        source,
        imports: "",
        draft: {
          name: "fetch",
          description: "Calls fetch.",
          inputSchema: {
            type: "object",
            properties: {
              url: {},
              retries: { type: "integer", default: 3 },
            },
            required: ["url"],
          },
          executionType: "python",
          authRef: null,
          source: { kind: "python", file: "net.py", function: "fetch" },
        },
      },
    ],
  };
}

describe("M7-T5 an untyped parameter gets a type from the model", () => {
  const suggest = (types: Record<string, string>) =>
    answer([
      {
        function: "fetch",
        description: "Fetches a page.",
        parameters: { url: "The address." },
        types,
        risk: "",
      },
    ]);

  test("test_M7_T5_the_model_supplies_the_type_and_the_code_keeps_the_rest", async () => {
    const c = await newServer("m7-t5-a", true);
    reply = () => suggest({ url: "string", retries: "string" });
    const report = await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      untypedAnalysis(),
      { client },
    );
    expect(report.suggested.map((s) => s.name)).toEqual(["fetch"]);
    const [tool] = await listTools(env.db, c.caller, c.server.id, {
      includeSuggested: true,
    });
    const schema = tool!.definition.inputSchema as {
      properties: Record<string, Record<string, unknown>>;
      required: string[];
    };
    expect(schema.properties["url"]).toEqual({
      type: "string",
      description: "The address.",
    });
    // The model tried to retype a parameter that already had a type: ignored.
    expect(schema.properties["retries"]).toEqual({
      type: "integer",
      default: 3,
    });
    expect(schema.required).toEqual(["url"]);
    // A function with a public name has nothing to warn about.
    expect(tool!.suggestion).toEqual({ note: null });
  });

  test("test_M7_T5_a_missing_or_unknown_type_leaves_the_function_skipped", async () => {
    const wrong: Record<string, string>[] = [
      {},
      { url: "banana" },
      { url: "__proto__" },
    ];
    for (const types of wrong) {
      const c = await newServer("m7-t5-b", true);
      reply = () => suggest(types);
      const report = await importWithSuggestions(
        env.db,
        c.caller,
        c.server.id,
        untypedAnalysis(),
        { client },
      );
      expect(report.suggested).toEqual([]);
      expect(report.skipped[0]!.reason).toContain(
        "parameter 'url' has no type hint; suggestion failed:",
      );
      expect(await all(c as never)).toEqual([]);
    }
  });

  test("test_M7_T5_the_model_is_told_which_parameters_need_a_type", async () => {
    const c = await newServer("m7-t5-c", true);
    reply = () => suggest({ url: "string" });
    await importWithSuggestions(
      env.db,
      c.caller,
      c.server.id,
      untypedAnalysis(),
      {
        client,
      },
    );
    expect(requests[0]!.user).toContain("needs a type: url");
  });
});
