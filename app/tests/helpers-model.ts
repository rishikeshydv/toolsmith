import http from "node:http";
import Anthropic from "@anthropic-ai/sdk";

/** A stand-in for the model API: answers with a text a test chooses, and records what it was sent. */
export async function startModelStandIn() {
  const requests: { model: string; system: string; user: string }[] = [];
  let reply: (user: string) => { status: number; text: string } = () => ({
    status: 200,
    text: "{}",
  });
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const user = body.messages[0].content as string;
      requests.push({ model: body.model, system: body.system, user });
      const { status, text } = reply(user);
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
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const client = new Anthropic({
    apiKey: "test-key-not-real",
    baseURL: `http://127.0.0.1:${(server.address() as { port: number }).port}`,
    maxRetries: 0,
  });
  return {
    client,
    requests,
    answer: (next: (user: string) => { status: number; text: string }) => {
      reply = next;
    },
    close: () => server.close(),
  };
}
