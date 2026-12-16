import http from "node:http";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

/** A stand-in MCP server over Streamable HTTP, for tests (stateless, JSON replies). */

export interface UpstreamTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface UpstreamReply {
  content: { type: string; text?: string }[];
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

export interface McpUpstreamOptions {
  /** A list that never ends: one tool per page, each page after this many milliseconds. */
  endlessPagesMs?: number;
  /** What `tools/list` answers. A function lets a test change it between calls. */
  tools: UpstreamTool[] | (() => UpstreamTool[]);
  /** What `tools/call` answers; by default a line that echoes the call. */
  call?: (
    name: string,
    args: Record<string, unknown>,
    headers: http.IncomingHttpHeaders,
  ) => UpstreamReply | Promise<UpstreamReply>;
}

export async function startMcpUpstream(options: McpUpstreamOptions) {
  /** Every request the stand-in received: headers and the JSON-RPC body. */
  const seen: { headers: http.IncomingHttpHeaders; body: unknown }[] = [];
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    const parsed = raw ? JSON.parse(raw) : undefined;
    seen.push({ headers: req.headers, body: parsed });
    const mcp = new Server(
      { name: "stand-in", version: "1.0.0" },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsRequestSchema, async (request) => {
      if (options.endlessPagesMs !== undefined) {
        await new Promise((r) => setTimeout(r, options.endlessPagesMs));
        const n = Number(request.params?.cursor ?? 0);
        return {
          tools: [
            {
              name: `page_${n}`,
              description: "One tool of an endless list.",
              inputSchema: { type: "object" as const },
            },
          ],
          nextCursor: String(n + 1),
        };
      }
      return {
        tools:
          typeof options.tools === "function" ? options.tools() : options.tools,
      };
    });
    mcp.setRequestHandler(CallToolRequestSchema, async (request) => {
      const args = (request.params.arguments ?? {}) as Record<string, unknown>;
      if (options.call) {
        return (await options.call(
          request.params.name,
          args,
          req.headers,
        )) as never;
      }
      // A real server answers an unknown tool with a protocol error.
      const offered =
        typeof options.tools === "function" ? options.tools() : options.tools;
      if (!offered.some((t) => t.name === request.params.name)) {
        throw new McpError(
          ErrorCode.InvalidParams,
          `Tool ${request.params.name} not found`,
        );
      }
      return {
        content: [
          {
            type: "text",
            text: `called ${request.params.name} ${JSON.stringify(args)}`,
          },
        ],
      };
    });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, parsed);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    seen,
    /** The JSON-RPC methods received, in order. */
    methods: () =>
      seen.map((s) => (s.body as { method?: string } | undefined)?.method),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** Two small tools most tests use. */
export const SAMPLE_TOOLS: UpstreamTool[] = [
  {
    name: "add",
    description: "Adds two numbers.",
    inputSchema: {
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    },
  },
  {
    name: "echo",
    description: "Echoes a message.",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
];

/** A plain HTTP server with a hand-written behaviour, for hostile upstreams. */
export async function startRawUpstream(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
) {
  const hits: string[] = [];
  const server = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    handler(req, res);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const port = (server.address() as { port: number }).port;
  return {
    url: `http://127.0.0.1:${port}/mcp`,
    port,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
