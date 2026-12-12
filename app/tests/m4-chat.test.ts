import http from "node:http";
import Anthropic from "@anthropic-ai/sdk";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { createFakeAnthropic } from "../../scripts/fake-anthropic.mjs";
import {
  CHAT_MODELS,
  getChat,
  sendChatMessage,
} from "../src/server/chat/service";
import { AppError } from "../src/server/errors";
import { createSecret } from "../src/server/secrets-service";
import { createServer, createTool, importTools } from "../src/server/services";
import { toolDefinitionSchema } from "../src/shared/tool-definition";
import { makeEnv, restTool, startUpstream } from "./helpers";

let env: Awaited<ReturnType<typeof makeEnv>>;
let upstream: Awaited<ReturnType<typeof startUpstream>>;
let fake: ReturnType<typeof createFakeAnthropic>;
let client: Anthropic;
let sandbox: http.Server;
let sandboxPort = 0;
const sandboxCalls: unknown[] = [];

const local = { allowPrivate: true };
const options = { callOptions: local };

beforeAll(async () => {
  env = await makeEnv();
  upstream = await startUpstream();
  fake = createFakeAnthropic();
  await new Promise<void>((r) => fake.server.listen(0, "127.0.0.1", r));
  client = new Anthropic({
    apiKey: "test-key-not-real",
    baseURL: `http://127.0.0.1:${(fake.server.address() as { port: number }).port}`,
    maxRetries: 0,
  });
  // A stand-in for the sandbox worker; the real one is exercised by the
  // sandbox's own tests and the M4 walkthrough.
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
          result: { sum: (body.arguments.a ?? 0) + (body.arguments.b ?? 0) },
          error: null,
          stdout: "adding\n",
          stderr: "",
          truncated: false,
          durationMs: 3,
          backend: "fake",
        }),
      );
    });
  });
  await new Promise<void>((r) => sandbox.listen(0, "127.0.0.1", r));
  sandboxPort = (sandbox.address() as { port: number }).port;
  process.env["SANDBOX_URL"] = `http://127.0.0.1:${sandboxPort}`;
}, 60_000);

afterAll(async () => {
  await upstream.close();
  await new Promise<void>((r) => fake.server.close(() => r()));
  await new Promise<void>((r) => sandbox.close(() => r()));
  delete process.env["SANDBOX_URL"];
});

async function failure(p: Promise<unknown>): Promise<AppError> {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(AppError);
    return e as AppError;
  }
  throw new Error("expected a rejection");
}

/** A server with a few real tools: bearer-protected GET, an item GET, an item POST, an echo. */
async function setupServer(label: string) {
  const user = await env.signUpWithWorkspace(label);
  const server = await createServer(env.db, user.caller, user.workspaceId, {
    name: "Chat server",
  });
  await createSecret(env.db, user.caller, user.workspaceId, {
    name: "upstream-bearer",
    secret: { type: "bearer", token: "bearer-token-12345" },
  });
  const make = (def: Record<string, unknown>) =>
    createTool(env.db, user.caller, server.id, def);
  await make(
    restTool(upstream.baseUrl, "/bearer", {
      name: "check_bearer",
      description:
        "Checks the bearer-protected route and reports whether the credential was accepted.",
      authRef: "secret:upstream-bearer",
    }),
  );
  await make(
    restTool(upstream.baseUrl, "/echo", {
      name: "echo_request",
      description:
        "Calls the echo route, which returns the request it received.",
      authRef: "secret:upstream-bearer",
    }),
  );
  await make({
    ...restTool(upstream.baseUrl, "/items/{id}", {
      name: "get_item",
      description: "Fetches one item by its id from the upstream.",
    }),
    inputSchema: {
      type: "object",
      properties: { id: { type: "string", description: "The item id." } },
      required: ["id"],
    },
    source: {
      kind: "rest",
      method: "get",
      path: "/items/{id}",
      serverUrl: upstream.baseUrl,
      parameters: [{ name: "id", in: "path" }],
      bodyProperty: null,
      bodyContentType: null,
    },
  });
  await make({
    ...restTool(upstream.baseUrl, "/items", {
      name: "create_item",
      description: "Creates an item from the JSON body given.",
    }),
    inputSchema: {
      type: "object",
      properties: {
        body: { type: "object", description: "The item to create." },
      },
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
  return { ...user, server };
}

describe("M4-D2 Try Chat works with each target model", () => {
  test("test_M4_D2_two_models_are_offered", () => {
    expect(CHAT_MODELS.map((m) => m.id)).toEqual([
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
    ]);
  });

  test.each(CHAT_MODELS.map((m) => [m.id]))(
    "test_M4_D2_multi_step_task_on_%s",
    async (model) => {
      const a = await setupServer(`chat-${model}`);
      const before = fake.requests.length;
      const reply = await sendChatMessage(
        env.db,
        a.caller,
        a.server.id,
        {
          model,
          message:
            'Please do this: CALL check_bearer {} THEN CALL get_item {"id":"7"} THEN CALL create_item {"body":{"n":1}}',
        },
        { ...options, client },
      );
      expect(reply.stopReason).toBe("end_turn");
      expect(reply.reply).toContain("Finished 3 step(s)");
      expect(reply.steps).toBe(4); // three tool rounds and the final answer
      expect(reply.trace.map((t) => [t.seq, t.turn, t.tool, t.ok])).toEqual([
        [1, 1, "check_bearer", true],
        [2, 1, "get_item", true],
        [3, 1, "create_item", true],
      ]);

      // The model API was called with the model chosen, and with this server's tools.
      const calls = fake.requests.slice(before);
      expect(calls).toHaveLength(4);
      expect(new Set(calls.map((c) => c.body.model))).toEqual(new Set([model]));
      expect(calls[0]!.body.tools.map((t: { name: string }) => t.name)).toEqual(
        ["check_bearer", "create_item", "echo_request", "get_item"],
      );
      // No forced tool choice and no prefilled reply, which these models reject.
      for (const c of calls) {
        expect(c.body.tool_choice).toBeUndefined();
        expect(c.body.messages.at(-1).role).toBe("user");
      }
    },
  );

  test("test_M4_D2_the_conversation_continues_on_the_same_model_only", async () => {
    const a = await setupServer("continue");
    const first = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: 'CALL get_item {"id":"1"}' },
      { ...options, client },
    );
    const second = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      {
        runId: first.runId,
        model: "claude-sonnet-5-5",
        message: 'CALL get_item {"id":"2"}',
      },
      { ...options, client },
    );
    expect(second.runId).toBe(first.runId);
    // Numbering carries on across messages in one chat.
    expect(second.trace.map((t) => [t.seq, t.turn])).toEqual([[2, 2]]);

    const chat = await getChat(env.db, a.caller, a.server.id, first.runId);
    expect(
      chat.messages.filter((m) => m.role === "user").map((m) => m.text),
    ).toEqual(['CALL get_item {"id":"1"}', 'CALL get_item {"id":"2"}']);
    expect(chat.trace.map((t) => t.tool)).toEqual(["get_item", "get_item"]);

    const switched = await failure(
      sendChatMessage(
        env.db,
        a.caller,
        a.server.id,
        { runId: first.runId, model: "claude-haiku-5-5", message: "hi" },
        { ...options, client },
      ),
    );
    expect(switched.code).toBe("model_changed");
  });
});

describe("M4-D3 every tool call is in the trace with inputs, upstream request and response", () => {
  test("test_M4_D3_trace_matches_what_the_upstream_itself_saw_and_hides_credentials", async () => {
    const a = await setupServer("trace");
    const seen = upstream.log.length;
    const reply = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      {
        model: "claude-haiku-5-5",
        message:
          'CALL check_bearer {} THEN CALL get_item {"id":"a b"} THEN CALL create_item {"body":{"n":1,"s":"x"}} THEN CALL echo_request {}',
      },
      { ...options, client },
    );
    const log = upstream.log.slice(seen);
    expect(reply.trace).toHaveLength(4);
    expect(log).toHaveLength(4);

    reply.trace.forEach((entry, i) => {
      const heard = log[i]!;
      // What the model asked for.
      expect(entry.input).toEqual(
        [{}, { id: "a b" }, { body: { n: 1, s: "x" } }, {}][i],
      );
      // What was sent upstream matches what the API recorded.
      expect(entry.request!.method).toBe(heard.method);
      expect(
        new URL(entry.request!.url).pathname +
          new URL(entry.request!.url).search,
      ).toBe(heard.url);
      // And the response is the API's answer.
      expect(entry.response!.status).toBe(200);
      expect(entry.durationMs).toBeGreaterThanOrEqual(0);
      expect(entry.kind).toBe("rest");
    });

    // The API really received the credential...
    expect(log[0]!.authorization).toBe("Bearer bearer-token-12345");
    // ...and the trace shows the header was sent but not its value.
    expect(reply.trace[0]!.request!.headers["authorization"]).toBe(
      "[redacted]",
    );
    expect(reply.trace[2]!.request!.body).toBe('{"n":1,"s":"x"}');
    expect(JSON.parse(reply.trace[1]!.response!.body).id).toBe("a b");

    // Neither the trace, the reply, nor anything the model was shown contains the credential.
    const everythingShown = JSON.stringify([
      reply,
      fake.requests.slice(-5).map((r) => r.body),
    ]);
    expect(everythingShown).not.toContain("bearer-token-12345");
    const stored = await getChat(env.db, a.caller, a.server.id, reply.runId);
    expect(JSON.stringify(stored)).not.toContain("bearer-token-12345");
  });

  test("test_M4_D3_python_tool_calls_are_traced_with_function_result_and_output", async () => {
    const a = await setupServer("trace-py");
    await importTools(env.db, a.caller, a.server.id, {
      definitions: [
        toolDefinitionSchema.parse({
          name: "add",
          description: "Adds two numbers and returns their sum.",
          inputSchema: {
            type: "object",
            properties: { a: { type: "integer" }, b: { type: "integer" } },
            required: ["a", "b"],
          },
          executionType: "python",
          authRef: null,
          source: { kind: "python", file: "math_tools.py", function: "add" },
        }),
      ],
      skipped: [],
      warnings: [],
      files: [
        {
          path: "math_tools.py",
          content: "def add(a, b):\n    return {'sum': a + b}\n",
        },
      ],
    });
    const before = sandboxCalls.length;
    const reply = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: 'CALL add {"a":1,"b":2}' },
      { ...options, client },
    );
    const entry = reply.trace[0]!;
    expect(entry.kind).toBe("python");
    expect(entry.input).toEqual({ a: 1, b: 2 });
    expect(entry.python).toMatchObject({
      file: "math_tools.py",
      function: "add",
      stdout: "adding\n",
    });
    expect(JSON.parse(entry.response!.body)).toEqual({ sum: 3 });
    expect(reply.reply).toContain('"sum":3');
    // The sandbox was sent the server's stored file and the model's arguments.
    const sent = sandboxCalls[before] as {
      files: { path: string }[];
      file: string;
      function: string;
      arguments: object;
    };
    expect(sent.files.map((f) => f.path)).toEqual(["math_tools.py"]);
    expect([sent.file, sent.function, sent.arguments]).toEqual([
      "math_tools.py",
      "add",
      { a: 1, b: 2 },
    ]);
  });

  test("test_M4_D3_a_failed_call_is_in_the_trace_with_why_and_the_model_is_told", async () => {
    const a = await setupServer("trace-fail");
    const reply = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      {
        model: "claude-sonnet-5-5",
        message:
          'CALL nope {} THEN CALL get_item {} THEN CALL get_item {"id":"ok"}',
      },
      { ...options, client },
    );
    expect(
      reply.trace.map((t) => [t.tool, t.ok, t.error?.code ?? null]),
    ).toEqual([
      ["nope", false, "unknown_tool"],
      ["get_item", false, "invalid_arguments"],
      ["get_item", true, null],
    ]);
    // The model saw the errors as errors, and carried on to the third step.
    expect(reply.reply).toContain("ERROR");
    expect(reply.stopReason).toBe("end_turn");
  });
});

describe("M4 chat edge cases", () => {
  test("test_M4_a_step_limit_stops_the_loop_and_the_chat_can_go_on", async () => {
    const a = await setupServer("limit");
    const limited = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      {
        model: "claude-sonnet-5-5",
        message:
          'CALL get_item {"id":"1"} THEN CALL get_item {"id":"2"} THEN CALL get_item {"id":"3"}',
      },
      { ...options, client, maxSteps: 2 },
    );
    expect(limited.stopReason).toBe("step_limit");
    expect(limited.reply).toContain("Stopped after 2");
    // The stored conversation is still valid: the next message works.
    const next = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      {
        runId: limited.runId,
        model: "claude-sonnet-5-5",
        message: 'CALL get_item {"id":"4"}',
      },
      { ...options, client },
    );
    expect(next.stopReason).toBe("end_turn");
  });

  test("test_M4_a_refusal_is_reported_not_treated_as_an_answer", async () => {
    const a = await setupServer("refuse");
    const r = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-haiku-5-5", message: "REFUSE" },
      { ...options, client },
    );
    expect(r.stopReason).toBe("refusal");
    expect(r.reply).toContain("can't help");
  });

  test("test_M4_a_model_api_failure_is_a_clear_502_and_the_chat_stays_usable", async () => {
    const a = await setupServer("apifail");
    const err = await failure(
      sendChatMessage(
        env.db,
        a.caller,
        a.server.id,
        { model: "claude-sonnet-5-5", message: "FAIL 529" },
        { ...options, client },
      ),
    );
    expect(err.status).toBe(502);
    expect(err.code).toBe("model_error");
    expect(err.message).toContain("529");
    expect(err.message).not.toContain("test-key-not-real");
  });

  test("test_M4_without_an_api_key_chat_says_how_to_set_one_up", async () => {
    const a = await setupServer("nokey");
    const saved = process.env["ANTHROPIC_API_KEY"];
    delete process.env["ANTHROPIC_API_KEY"];
    try {
      const err = await failure(
        sendChatMessage(
          env.db,
          a.caller,
          a.server.id,
          { model: "claude-sonnet-5-5", message: "hi" },
          options,
        ),
      );
      expect(err.status).toBe(400);
      expect(err.code).toBe("chat_not_configured");
      expect(err.message).toContain("ANTHROPIC_API_KEY");
    } finally {
      if (saved !== undefined) process.env["ANTHROPIC_API_KEY"] = saved;
    }
  });

  test.each([
    ["an unknown model", { model: "gpt-nope", message: "hi" }],
    ["an empty message", { model: "claude-sonnet-5-5", message: "   " }],
    [
      "a huge message",
      { model: "claude-sonnet-5-5", message: "x".repeat(9000) },
    ],
    ["no model", { message: "hi" }],
  ])("test_M4_bad_input_%s_is_a_400", async (_label, input) => {
    const a = await setupServer("badinput");
    const err = await failure(
      sendChatMessage(env.db, a.caller, a.server.id, input, {
        ...options,
        client,
      }),
    );
    expect(err.status).toBe(400);
    expect(err.code).toBe("invalid_input");
  });

  test("test_M4_chats_belong_to_their_user_and_server", async () => {
    const a = await setupServer("owner");
    const b = await setupServer("stranger");
    const run = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: 'CALL get_item {"id":"1"}' },
      { ...options, client },
    );
    // A stranger gets nothing, neither the chat nor the ability to continue it.
    expect(
      (await failure(getChat(env.db, b.caller, a.server.id, run.runId))).status,
    ).toBe(404);
    expect(
      (
        await failure(
          sendChatMessage(
            env.db,
            b.caller,
            a.server.id,
            { runId: run.runId, model: "claude-sonnet-5-5", message: "hi" },
            { ...options, client },
          ),
        )
      ).status,
    ).toBe(404);
    // And the owner cannot read it through another server.
    expect(
      (
        await failure(
          getChat(
            env.db,
            a.caller,
            (
              await createServer(env.db, a.caller, a.workspaceId, {
                name: "Other",
              })
            ).id,
            run.runId,
          ),
        )
      ).status,
    ).toBe(404);
  });

  test("test_M4_a_server_with_no_tools_can_still_chat", async () => {
    const user = await env.signUpWithWorkspace("notools");
    const server = await createServer(env.db, user.caller, user.workspaceId, {
      name: "Empty",
    });
    const r = await sendChatMessage(
      env.db,
      user.caller,
      server.id,
      { model: "claude-haiku-5-5", message: "hello" },
      { ...options, client },
    );
    expect(r.stopReason).toBe("end_turn");
    expect(r.trace).toEqual([]);
  });
});

describe("M4 chat after the first verification", () => {
  test("test_M4_D3_two_sends_on_one_chat_at_once_never_lose_a_traced_call", async () => {
    const a = await setupServer("busy");
    const first = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: 'CALL get_item {"id":"1"}' },
      { ...options, client },
    );
    const send = (id: string) =>
      sendChatMessage(
        env.db,
        a.caller,
        a.server.id,
        {
          runId: first.runId,
          model: "claude-sonnet-5-5",
          message: `CALL get_item {"id":"${id}"}`,
        },
        { ...options, client },
      );
    const results = await Promise.allSettled([send("2"), send("3"), send("4")]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results) {
      if (r.status === "rejected") {
        expect(r.reason).toMatchObject({ status: 409, code: "chat_busy" });
      }
    }
    // Every call that ran is in the stored trace, and the chat is usable again.
    const chat = await getChat(env.db, a.caller, a.server.id, first.runId);
    expect(chat.trace).toHaveLength(2);
    await send("5");
  });

  test("test_M4_D3_a_run_id_that_is_not_a_uuid_is_a_400", async () => {
    const a = await setupServer("badrun");
    for (const runId of ["x\u0000y", "not-a-uuid", ""]) {
      const err = await failure(
        sendChatMessage(
          env.db,
          a.caller,
          a.server.id,
          { runId, model: "claude-sonnet-5-5", message: "hi" },
          { ...options, client },
        ),
      );
      expect(err.status).toBe(400);
    }
  });
});

describe("M4 fixes after the second verification", () => {
  const toolUse = (n: number) => ({
    content: Array.from({ length: n }, (_, i) => ({
      type: "tool_use",
      id: `toolu_${i}`,
      name: "check_bearer",
      input: {},
    })),
    stop_reason: "tool_use",
  });
  const scripted = (steps: (() => unknown)[]) =>
    ({
      messages: {
        create: async () => {
          const next = steps.shift();
          if (!next) throw new Error("the script ran out");
          return next();
        },
      },
    }) as unknown as Anthropic;

  test("test_M4_D3_a_model_failure_after_a_tool_ran_still_shows_the_call_and_the_chat", async () => {
    const a = await setupServer("modelfail");
    const seen = upstream.log.length;
    const failing = scripted([
      () => toolUse(1),
      () => {
        throw new Anthropic.APIError(
          529,
          { error: { message: "overloaded" } },
          "overloaded",
          new Headers(),
        );
      },
    ]);
    const reply = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: "check the bearer route" },
      { ...options, client: failing },
    );
    expect(reply.stopReason).toBe("model_error");
    expect(reply.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(reply.trace.map((t) => [t.tool, t.ok])).toEqual([
      ["check_bearer", true],
    ]);
    expect(reply.reply).toContain("model API failed");
    expect(upstream.log.length).toBe(seen + 1);
    // The conversation is stored and can go on.
    const stored = await getChat(env.db, a.caller, a.server.id, reply.runId);
    expect(stored.trace).toHaveLength(1);
  });

  test("test_M4_a_model_failure_before_any_tool_ran_is_still_an_error", async () => {
    const a = await setupServer("modelfail2");
    const failing = scripted([
      () => {
        throw new Anthropic.APIError(
          529,
          { error: { message: "overloaded" } },
          "overloaded",
          new Headers(),
        );
      },
    ]);
    await expect(
      sendChatMessage(
        env.db,
        a.caller,
        a.server.id,
        { model: "claude-sonnet-5-5", message: "hello" },
        { ...options, client: failing },
      ),
    ).rejects.toMatchObject({ status: 502, code: "model_error" });
  });

  test("test_M4_only_sixteen_tool_calls_run_for_one_model_answer", async () => {
    const a = await setupServer("manycalls");
    const seen = upstream.log.length;
    const model = scripted([
      () => toolUse(40),
      () => ({
        content: [{ type: "text", text: "done" }],
        stop_reason: "end_turn",
      }),
    ]);
    const reply = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: "call it forty times" },
      { ...options, client: model },
    );
    expect(reply.trace).toHaveLength(40);
    expect(reply.trace.filter((t) => t.ok)).toHaveLength(16);
    expect(
      reply.trace.filter((t) => t.error?.code === "too_many_calls"),
    ).toHaveLength(24);
    expect(upstream.log.length).toBe(seen + 16);
  });

  test("test_M4_someone_elses_chat_is_not_found_even_while_it_is_busy", async () => {
    const a = await setupServer("busyowner");
    const b = await setupServer("busyother");
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    const first = scripted([
      () => ({
        content: [{ type: "text", text: "one" }],
        stop_reason: "end_turn",
      }),
    ]);
    const started = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: "hi" },
      { ...options, client: first },
    );
    const slow = {
      messages: {
        create: async () => {
          await held;
          return {
            content: [{ type: "text", text: "two" }],
            stop_reason: "end_turn",
          };
        },
      },
    } as unknown as Anthropic;
    const pending = sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: "again", runId: started.runId },
      { ...options, client: slow },
    );
    await new Promise((r) => setTimeout(r, 100));
    const owner = await sendChatMessage(
      env.db,
      a.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: "x", runId: started.runId },
      { ...options, client: first },
    ).catch((e: AppError) => e);
    expect((owner as AppError).status).toBe(409);
    const stranger = await sendChatMessage(
      env.db,
      b.caller,
      a.server.id,
      { model: "claude-sonnet-5-5", message: "x", runId: started.runId },
      { ...options, client: first },
    ).catch((e: AppError) => e);
    expect((stranger as AppError).status).toBe(404);
    release();
    await pending;
  });
});
