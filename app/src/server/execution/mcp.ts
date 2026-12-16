import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { fetch as undiciFetch } from "undici";
import { z } from "zod";
import {
  credentialInUrl,
  type ToolDefinition,
} from "../../shared/tool-definition";
import { AppError } from "../errors";
import { scrubAndCut } from "../scrub";
import { scrubNeedles, type SecretPayload } from "../vault";
import {
  blockedError,
  isBlockedAddress,
  makeAgent,
  MAX_RESPONSE_BYTES,
  REDACTED,
  TIMEOUT_MS,
  validateArguments,
  type RestOptions,
} from "./rest";

// Calls to a tool that lives in an upstream MCP server. Streamable HTTP only,
// one fresh connection per call (nothing is kept between calls), and the same
// address rules, size and time limits and credential scrubbing as REST tools.

const CLIENT_INFO = { name: "toolsmith", version: "0.1.0" };
/** What a tool list must look like; each tool is checked on its own afterwards. */
const listSchema = z.object({
  tools: z.array(z.unknown()),
  nextCursor: z.string().optional(),
});
/** Tools one upstream may list in one import; the rest is reported. */
export const MAX_UPSTREAM_TOOLS = 5000;
const MAX_LIST_PAGES = 100;
/** All the pages of one tool list together. */
const LIST_DEADLINE_MS = 60_000;

export interface McpResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  truncated: boolean;
  requestUrl: string;
  method: string;
  durationMs: number;
  requestHeaders: Record<string, string>;
  requestBody: string | null;
  /** True when the upstream marked its own reply as an error. */
  isError: boolean;
}

export interface UpstreamTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** The credential as headers. Only header-based secrets fit an MCP upstream. */
function headersFor(secret: SecretPayload | null): Record<string, string> {
  if (!secret) return {};
  if (secret.type === "bearer") {
    return { authorization: `Bearer ${secret.token}` };
  }
  if (secret.type === "basic") {
    return {
      authorization:
        "Basic " +
        Buffer.from(`${secret.username}:${secret.password}`).toString("base64"),
    };
  }
  if (secret.type === "apiKey" && secret.in === "header") {
    return { [secret.name.toLowerCase()]: secret.value };
  }
  throw new AppError(
    400,
    "unsupported_secret",
    "an MCP upstream takes its credential in a header: use a bearer, basic or header API-key secret",
  );
}

const STDIO_NOTE =
  " A server that only speaks stdio cannot be imported: Toolsmith does not run other people's programs, so expose it over HTTP first.";

function checkAddress(raw: string, allowPrivate: boolean): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AppError(
      400,
      "invalid_input",
      `the upstream address must be a web address such as https://host/mcp.${STDIO_NOTE}`,
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new AppError(
      400,
      "invalid_input",
      `the upstream address must start with http:// or https://.${STDIO_NOTE}`,
    );
  }
  if (url.username || url.password || credentialInUrl(raw, "") !== null) {
    throw new AppError(
      400,
      "credential_in_url",
      "put credentials in the vault, not in the upstream address",
    );
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (net.isIP(host) !== 0 && !allowPrivate && isBlockedAddress(host)) {
    throw blockedError();
  }
  return url;
}

type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

/** A fetch that connects only to allowed addresses, never follows a redirect and cuts a reply that is too long. */
function guardedFetch(
  agent: ReturnType<typeof makeAgent>["agent"],
  timeoutMs: number,
): FetchLike {
  return async (input, init) => {
    const signals = [AbortSignal.timeout(timeoutMs)];
    if (init?.signal) signals.push(init.signal);
    const response = await undiciFetch(String(input), {
      ...(init as object),
      redirect: "manual",
      signal: AbortSignal.any(signals),
      dispatcher: agent,
    } as never);
    if (response.status >= 300 && response.status < 400) {
      throw new AppError(
        502,
        "upstream_redirect",
        "the upstream answered with a redirect, which is not followed",
      );
    }
    if (!response.body) {
      return new Response(null, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers as unknown as HeadersInit,
      });
    }
    let size = 0;
    const capped = (
      response.body as unknown as ReadableStream<Uint8Array>
    ).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.length;
          if (size > MAX_UPSTREAM_BYTES) {
            controller.error(
              new AppError(
                502,
                "upstream_too_large",
                "the upstream's reply is larger than the limit",
              ),
            );
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(capped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers as unknown as HeadersInit,
    });
  };
}

/** The most a whole upstream reply may be before it is read: well above what is shown. */
const MAX_UPSTREAM_BYTES = 8 * MAX_RESPONSE_BYTES;

/** Turns what went wrong into an error that carries no address or credential. */
function failure(e: unknown, sawBlocked: boolean): AppError {
  if (sawBlocked) return blockedError();
  if (e instanceof AppError) return e;
  const name = (e as Error).name;
  if (
    name === "UnauthorizedError" ||
    (e as Error).constructor?.name === "UnauthorizedError"
  ) {
    return new AppError(
      502,
      "upstream_unauthorized",
      "the upstream refused the credential (HTTP 401)",
    );
  }
  if (name === "TimeoutError" || name === "AbortError") {
    return new AppError(
      502,
      "upstream_timeout",
      "the upstream did not answer within 30 seconds",
    );
  }
  const code = (e as { code?: number }).code;
  if (e instanceof StreamableHTTPError && typeof code === "number") {
    if (code === 401 || code === 403) {
      return new AppError(
        502,
        "upstream_unauthorized",
        `the upstream refused the credential (HTTP ${code})`,
      );
    }
    return new AppError(
      400,
      "not_an_mcp_server",
      `the address answered with HTTP ${code}, which is not how an MCP server answers over Streamable HTTP.${STDIO_NOTE}`,
    );
  }
  const cause = (e as { cause?: { code?: string } }).cause;
  const network =
    cause?.code !== undefined ||
    ((e as Error).name === "TypeError" &&
      (e as Error).message === "fetch failed");
  if (!network) {
    // It answered, but not the way an MCP server does (a web page, a 404, a
    // reply that is not JSON-RPC).
    return new AppError(
      400,
      "not_an_mcp_server",
      `the address did not answer as an MCP server over Streamable HTTP.${STDIO_NOTE}`,
    );
  }
  // Never include the address or the message: either could carry a credential.
  return new AppError(
    502,
    "upstream_unreachable",
    `could not reach the upstream${cause?.code ? ` (${cause.code})` : ""}`,
  );
}

/** Opens a connection to an upstream, runs `use` on it, and always closes it. */
async function withClient<T>(
  address: string,
  secret: SecretPayload | null,
  options: RestOptions,
  use: (client: Client) => Promise<T>,
): Promise<T> {
  const allowPrivate =
    options.allowPrivate ?? process.env["ALLOW_PRIVATE_UPSTREAMS"] === "1";
  const url = checkAddress(address, allowPrivate);
  const headers = headersFor(secret);
  const { agent, state } = makeAgent(allowPrivate);
  const transport = new StreamableHTTPClientTransport(url, {
    requestInit: { headers },
    fetch: guardedFetch(agent, options.timeoutMs ?? TIMEOUT_MS) as never,
  });
  const client = new Client(CLIENT_INFO);
  try {
    await client.connect(transport);
    return await use(client);
  } catch (e) {
    // A refused address comes first: the SDK may wrap the error that says so.
    if (state.sawBlocked) throw blockedError();
    if (e instanceof McpError) {
      if (e.code === ErrorCode.RequestTimeout) {
        throw new AppError(
          502,
          "upstream_timeout",
          "the upstream did not answer in time",
        );
      }
      throw e;
    }
    throw failure(e, state.sawBlocked);
  } finally {
    // End the session on a server that keeps them (a no-op on a stateless one).
    await transport.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
    await agent.close();
  }
}

/**
 * Lists the tools of an upstream MCP server.
 *
 * Returns what the server offers, up to a limit, and whether the server
 * offered more than that.
 */
export async function listUpstreamTools(
  address: string,
  secret: SecretPayload | null,
  options: RestOptions = {},
): Promise<{ tools: UpstreamTool[]; more: boolean; serverName: string }> {
  return withClient(address, secret, options, async (client) => {
    const tools: UpstreamTool[] = [];
    let cursor: string | undefined;
    let more = false;
    // All the pages together get one deadline, so a list that never ends
    // cannot hold a request for long.
    const deadline = Date.now() + (options.timeoutMs ?? LIST_DEADLINE_MS);
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const left = deadline - Date.now();
      if (left <= 0) {
        throw new AppError(
          502,
          "upstream_timeout",
          "the upstream took too long to list its tools",
        );
      }
      // The SDK's own `listTools` rejects the whole list if one tool is
      // malformed; reading the list here lets each tool stand on its own.
      const answer = await client.request(
        { method: "tools/list", params: cursor ? { cursor } : {} },
        listSchema,
        { timeout: Math.min(left, options.timeoutMs ?? TIMEOUT_MS) },
      );
      for (const raw of answer.tools) {
        if (tools.length >= MAX_UPSTREAM_TOOLS) {
          more = true;
          break;
        }
        const tool = raw as {
          name?: unknown;
          description?: unknown;
          inputSchema?: unknown;
        };
        tools.push({
          name: typeof tool.name === "string" ? tool.name : "",
          description:
            typeof tool.description === "string" ? tool.description : "",
          inputSchema:
            tool.inputSchema !== null &&
            typeof tool.inputSchema === "object" &&
            !Array.isArray(tool.inputSchema)
              ? (tool.inputSchema as Record<string, unknown>)
              : { type: "invalid" },
        });
      }
      cursor = answer.nextCursor;
      if (!cursor || more) break;
      if (page === MAX_LIST_PAGES - 1) more = true;
    }
    return {
      tools,
      more,
      serverName: client.getServerVersion()?.name ?? "",
    };
  }).catch((e: unknown) => {
    if (e instanceof McpError) {
      throw new AppError(
        502,
        "upstream_error",
        "the address answered, but not as an MCP server that lists tools",
      );
    }
    throw e;
  });
}

/** Calls one tool of an upstream MCP server. */
export async function executeMcp(
  def: ToolDefinition,
  args: Record<string, unknown>,
  secret: SecretPayload | null,
  options: RestOptions = {},
): Promise<McpResult> {
  const source = def.source;
  if (source?.kind !== "mcp") {
    throw new AppError(
      400,
      "not_an_mcp_tool",
      "this tool has no upstream MCP server",
    );
  }
  await validateArguments(def, args, options.owner);
  const needles = secret ? scrubNeedles(secret) : [];
  const started = Date.now();
  const shown = new URL(source.upstreamUrl);
  const displayUrl = `${shown.origin}${shown.pathname}`;
  const requestHeaders = Object.fromEntries(
    Object.keys(headersFor(secret)).map((k) => [k, REDACTED]),
  );
  const requestBody = JSON.stringify({
    name: source.upstreamTool,
    arguments: args,
  });
  try {
    const reply = await withClient(
      source.upstreamUrl,
      secret,
      options,
      (client) =>
        client.callTool(
          { name: source.upstreamTool, arguments: args },
          undefined,
          { timeout: options.timeoutMs ?? TIMEOUT_MS },
        ),
    );
    const parts: string[] = [];
    for (const item of (reply.content as { type: string; text?: string }[]) ??
      []) {
      parts.push(
        item.type === "text" && typeof item.text === "string"
          ? item.text
          : `[${item.type} content omitted]`,
      );
    }
    let text = parts.join("\n");
    if (!text && reply.structuredContent) {
      text = JSON.stringify(reply.structuredContent);
    }
    const margin = needles.reduce((m, n) => Math.max(m, n.length * 24), 0) + 16;
    const body = scrubAndCut(
      text,
      needles,
      REDACTED,
      MAX_RESPONSE_BYTES,
      false,
      margin,
    );
    const isError = reply.isError === true;
    return {
      status: isError ? 500 : 200,
      headers: {},
      body: body.text,
      truncated: body.truncated,
      requestUrl: displayUrl,
      method: "MCP",
      durationMs: Date.now() - started,
      requestHeaders,
      requestBody,
      isError,
    };
  } catch (e) {
    if (e instanceof McpError) {
      // The upstream answered with a protocol error: its words, scrubbed.
      // The SDK writes "MCP error <code>: " in front of the upstream's words,
      // sometimes twice; the code is kept out of what an agent reads.
      const said = e.message.replace(/^(MCP error -?\d+:\s*)+/, "");
      const message = scrubAndCut(
        `the upstream reported an error: ${said}`,
        needles,
        REDACTED,
        4000,
        false,
        0,
      );
      return {
        status: 500,
        headers: {},
        body: message.text,
        truncated: message.truncated,
        requestUrl: displayUrl,
        method: "MCP",
        durationMs: Date.now() - started,
        requestHeaders,
        requestBody,
        isError: true,
      };
    }
    throw e;
  }
}
