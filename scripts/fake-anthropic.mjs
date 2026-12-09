#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
// A stand-in for the Anthropic Messages API, for tests and for trying Try Chat without an API key.
// Usage: node scripts/fake-anthropic.mjs [port]     (default 4020)
//        then start the app with ANTHROPIC_API_KEY=anything ANTHROPIC_BASE_URL=http://127.0.0.1:4020
//
// It behaves like a model that follows a script written in the user's message:
//
//   CALL tool_name {"json":"args"} THEN CALL other_tool {} THEN ...
//
// It asks for one tool at a time, reads each result, and finishes with a short answer.
// Special messages:  "FAIL 529" answers with that HTTP error;  "REFUSE" answers with a refusal.
//
// It also checks requests the way the real API does, and answers 400 when they are malformed:
// every tool call must be answered by a tool result in the very next user message, all results
// in ONE message, no forced tool choice, no prefilled assistant turn, and valid tool names.
import http from "node:http";

const MODELS = new Set(["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5"]);

function textOf(content) {
  if (typeof content === "string") return content;
  return content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("\n");
}

/** Returns a problem description if the request would be rejected by the real API. */
function validate(body) {
  if (!MODELS.has(body.model)) return `unknown model ${body.model}`;
  if (!Array.isArray(body.messages) || body.messages.length === 0) return "messages is required";
  if (!(body.max_tokens > 0)) return "max_tokens is required";
  if (body.tool_choice && body.tool_choice.type !== "auto" && body.tool_choice.type !== "none") {
    return `tool_choice: type "${body.tool_choice.type}" is not supported for this model.`;
  }
  for (const tool of body.tools ?? []) {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(tool.name)) return `invalid tool name ${tool.name}`;
    if (tool.input_schema?.type !== "object") return `tool ${tool.name}: input_schema must be an object schema`;
  }
  const messages = body.messages;
  if (messages[messages.length - 1].role === "assistant") return "assistant prefill is not supported for this model";
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (m.role === "assistant" && Array.isArray(m.content)) {
      const calls = m.content.filter((b) => b.type === "tool_use").map((b) => b.id);
      if (calls.length > 0) {
        const next = messages[i + 1];
        if (!next || next.role !== "user" || !Array.isArray(next.content)) {
          return "a tool_use block must be followed by a user message holding tool_result blocks";
        }
        const answered = next.content.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id);
        for (const id of calls) if (!answered.includes(id)) return `tool_use ${id} has no tool_result in the next message`;
        for (const id of answered) if (!calls.includes(id)) return `tool_result for unknown tool_use ${id}`;
      }
    }
  }
  return null;
}

function parsePlan(text) {
  const plan = [];
  for (const part of text.split(/\s+THEN\s+/)) {
    // Any words may come before the first CALL ("Please do this: CALL ...").
    const m = /CALL\s+([A-Za-z0-9_-]+)\s*(\{[\s\S]*\})?\s*$/.exec(part);
    if (m) plan.push({ name: m[1], input: m[2] ? JSON.parse(m[2]) : {} });
  }
  return plan;
}

export function createFakeAnthropic() {
  const requests = [];
  let counter = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const send = (status, body) => {
        res.writeHead(status, { "content-type": "application/json", "request-id": `req_fake_${++counter}` });
        res.end(JSON.stringify(body));
      };
      const error = (status, type, message) => send(status, { type: "error", error: { type, message } });
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) return error(404, "not_found_error", "no such route");
      if (!req.headers["x-api-key"] && !req.headers.authorization) return error(401, "authentication_error", "missing API key");

      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return error(400, "invalid_request_error", "body is not JSON");
      }
      requests.push({ url: req.url, headers: req.headers, body });
      console.log(`request model=${body.model} tools=${(body.tools ?? []).length} messages=${body.messages?.length}`);
      const problem = validate(body);
      if (problem) return error(400, "invalid_request_error", problem);

      const messages = body.messages;
      // The script is in the first user message that holds text.
      const first = messages.find((m) => m.role === "user" && textOf(m.content).trim() !== "");
      const latestUserText = [...messages].reverse().find((m) => m.role === "user" && textOf(m.content).trim() !== "");
      const instruction = textOf(latestUserText.content);
      const fail = /FAIL (\d{3})/.exec(instruction);
      if (fail && messages[messages.length - 1] === latestUserText) {
        return error(Number(fail[1]), "overloaded_error", "simulated failure");
      }
      if (/REFUSE/.test(instruction) && messages[messages.length - 1] === latestUserText) {
        return send(200, {
          id: `msg_fake_${++counter}`, type: "message", role: "assistant", model: body.model,
          content: [{ type: "text", text: "I can't help with that." }],
          stop_reason: "refusal", stop_details: { type: "refusal", category: "general_harms", explanation: null },
          stop_sequence: null, usage: { input_tokens: 10, output_tokens: 5 },
        });
      }

      // How many tool rounds already happened since the latest user text message?
      const startIndex = messages.indexOf(latestUserText);
      const rounds = messages.slice(startIndex + 1).filter((m) => m.role === "assistant").length;
      const plan = parsePlan(instruction);
      const reply = (content, stop) =>
        send(200, {
          id: `msg_fake_${++counter}`, type: "message", role: "assistant", model: body.model, content,
          stop_reason: stop, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 },
        });

      if (rounds < plan.length) {
        const step = plan[rounds];
        return reply(
          [
            { type: "text", text: `Step ${rounds + 1}: calling ${step.name}.` },
            { type: "tool_use", id: `toolu_fake_${++counter}`, name: step.name, input: step.input },
          ],
          "tool_use",
        );
      }
      // Done: summarise the results it was given.
      const results = messages
        .slice(startIndex + 1)
        .filter((m) => m.role === "user" && Array.isArray(m.content))
        .flatMap((m) => m.content.filter((b) => b.type === "tool_result"))
        .map((b) => `${b.is_error ? "ERROR " : ""}${typeof b.content === "string" ? b.content : JSON.stringify(b.content)}`);
      void first;
      return reply([{ type: "text", text: `Finished ${plan.length} step(s). Results: ${results.join(" | ").slice(0, 600)}` }], "end_turn");
    });
  });
  return { server, requests };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const port = Number(process.argv[2] ?? 4020);
  createFakeAnthropic().server.listen(port, "127.0.0.1", () => console.log(`fake Anthropic API on http://127.0.0.1:${port}`));
}
