import dns from "node:dns";
import net from "node:net";
import Ajv2020 from "ajv/dist/2020.js";
import RE2 from "re2";
import { Agent, fetch as undiciFetch } from "undici";
import { exceedsDepth, hasLongArray } from "../../shared/depth";
import type { ToolDefinition } from "../../shared/tool-definition";
import { AppError } from "../errors";
import {
  sensitivePatterns,
  sensitiveStrings,
  type SecretPayload,
} from "../vault";

const TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const REDACTED = "[redacted]";

export interface RestResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  /** True when the upstream sent more than 1 MB and the rest was dropped. */
  truncated: boolean;
  /** The URL that was called, with any credential removed. */
  requestUrl: string;
  method: string;
  durationMs: number;
  /** The headers that were sent, with any credential replaced by [redacted]. */
  requestHeaders: Record<string, string>;
  /** The body that was sent (credentials scrubbed, cut at 64 KB), or null. */
  requestBody: string | null;
}

export interface RestOptions {
  /** Allow private and loopback addresses. For tests and local test APIs only. */
  allowPrivate?: boolean;
}

// --- Address checks ---

const blocked = new net.BlockList();
for (const [net4, bits] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16], // link-local, including cloud metadata services
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  blocked.addSubnet(net4, bits, "ipv4");
}
for (const [net6, bits] of [
  ["::", 128],
  ["::1", 128],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
  ["::", 96], // IPv4-compatible addresses such as ::127.0.0.1
  ["64:ff9b::", 96], // NAT64: IPv4 reached through an IPv6 gateway
  ["2002::", 16], // 6to4
  ["2001::", 32], // Teredo
  ["100::", 64], // discard-only
] as const) {
  blocked.addSubnet(net6, bits, "ipv6");
}

function isBlockedAddress(address: string): boolean {
  const family = net.isIP(address);
  if (family === 0) return true; // not an address: refuse
  if (family === 6) {
    // An IPv4 address written in IPv6 form, such as ::ffff:127.0.0.1.
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
    if (mapped) return blocked.check(mapped[1]!, "ipv4");
    return blocked.check(address, "ipv6");
  }
  return blocked.check(address, "ipv4");
}

const blockedError = () =>
  new AppError(
    400,
    "blocked_address",
    "calls to private, loopback and internal addresses are blocked",
  );

/**
 * Checks every address when the connection is made, so an attacker cannot
 * pass a name check and then switch the name to an internal address.
 */
function makeAgent(allowPrivate: boolean) {
  // Set when the address check refuses a connection. A flag is more reliable
  // than reading the error afterwards, because Node wraps connect errors
  // differently when a name has several addresses.
  const state = { sawBlocked: false };
  const agent = new Agent({
    connect: {
      lookup(hostname, options, callback) {
        dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
          if (err) return callback(err, "", 0);
          const list = Array.isArray(addresses) ? addresses : [];
          if (!allowPrivate && list.some((a) => isBlockedAddress(a.address))) {
            state.sawBlocked = true;
            return callback(new Error("blocked address"), "", 0);
          }
          const first = list[0];
          if (!first) return callback(new Error("no address"), "", 0);
          if (options.all) {
            return (callback as unknown as (e: null, l: typeof list) => void)(
              null,
              list,
            );
          }
          callback(null, first.address, first.family);
        });
      },
    },
    bodyTimeout: TIMEOUT_MS,
    headersTimeout: TIMEOUT_MS,
  });
  return { agent, state };
}

// --- Building the request ---

const MAX_ARGUMENT_DEPTH = 500;
const MAX_ARRAY_ITEMS = 5000;

// The same dialect (JSON Schema 2020-12) that saving a tool checks against.
// Patterns run on RE2, which cannot backtrack catastrophically: a pattern such
// as ^(a+)+$ would otherwise let one argument freeze the whole server.
const ajv = new Ajv2020({
  strict: false,
  allErrors: true,
  code: {
    regExp: Object.assign(
      (pattern: string, flags: string) => new RE2(pattern, flags),
      { code: 'new (require("re2"))' },
    ),
  },
});

export function validateArguments(
  def: ToolDefinition,
  args: Record<string, unknown>,
) {
  if (exceedsDepth(args, MAX_ARGUMENT_DEPTH)) {
    throw new AppError(
      400,
      "arguments_too_deep",
      `the arguments are nested more than ${MAX_ARGUMENT_DEPTH} levels deep`,
    );
  }
  // Checking `uniqueItems` compares items pairwise, so a very long array
  // could keep the server busy for minutes.
  if (hasLongArray(args, MAX_ARRAY_ITEMS)) {
    throw new AppError(
      400,
      "arguments_array_too_long",
      `an array in the arguments has more than ${MAX_ARRAY_ITEMS} items`,
    );
  }
  let validate;
  try {
    validate = ajv.compile(def.inputSchema);
  } catch (e) {
    throw new AppError(
      400,
      "invalid_schema",
      `this tool's input schema cannot be used: ${e instanceof Error ? e.message : "unknown error"}`,
    );
  }
  let valid: boolean;
  try {
    valid = validate(args);
  } catch (e) {
    if (e instanceof RangeError) {
      throw new AppError(
        400,
        "arguments_too_deep",
        "the arguments are nested too deeply to check",
      );
    }
    throw e;
  } finally {
    // Compiled schemas are cached by object; each call loads a new object, so
    // without this the cache would grow with every call.
    ajv.removeSchema(def.inputSchema);
  }
  if (valid) return;
  const issues = (validate.errors ?? []).map((e) => ({
    path:
      e.instancePath.replace(/^\//, "").replace(/\//g, ".") ||
      (e.params["missingProperty"] as string | undefined) ||
      "",
    message: e.message ?? "invalid",
  }));
  throw new AppError(
    400,
    "invalid_arguments",
    issues
      .map((i) => (i.path ? `${i.path}: ${i.message}` : i.message))
      .join("; "),
    issues,
  );
}

/**
 * Encodes one value for use as a single path segment. `.` and `..` cannot be
 * made safe by encoding: a URL parser reads `%2E%2E` as "go up" as well, which
 * would let an argument step outside the tool's own path. They are refused.
 */
function encodePathValue(value: string, name: string): string {
  if (value === "." || value === "..") {
    throw new AppError(
      400,
      "invalid_arguments",
      `${name}: a path value cannot be '.' or '..'`,
      [{ path: name, message: "cannot be '.' or '..'" }],
    );
  }
  return encodeURIComponent(value);
}

function appendQuery(params: URLSearchParams, name: string, value: unknown) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const v of value) appendQuery(params, name, v);
  } else if (typeof value === "object") {
    params.append(name, JSON.stringify(value));
  } else {
    params.append(name, String(value));
  }
}

interface Built {
  url: URL;
  displayUrl: string;
  method: string;
  headers: Record<string, string>;
  /** The same headers with credential values hidden, for the trace. */
  displayHeaders: Record<string, string>;
  body: string | undefined;
}

function buildRequest(
  def: ToolDefinition,
  args: Record<string, unknown>,
  secret: SecretPayload | null,
): Built {
  const source = def.source;
  if (source?.kind !== "openapi" && source?.kind !== "rest") {
    throw new AppError(
      400,
      "not_a_rest_tool",
      "this tool has no REST request settings",
    );
  }
  if (!source.serverUrl || !/^https?:\/\//i.test(source.serverUrl)) {
    throw new AppError(
      400,
      "no_server_url",
      "this tool has no base URL (http or https); set one in the tool's request settings",
    );
  }

  if (source.method === "trace") {
    throw new AppError(
      400,
      "unsupported_method",
      "TRACE requests are not supported",
    );
  }
  if (
    (source.method === "get" || source.method === "head") &&
    source.bodyProperty &&
    args[source.bodyProperty] !== undefined
  ) {
    throw new AppError(
      400,
      "invalid_request",
      `a ${source.method.toUpperCase()} request cannot carry a body; remove '${source.bodyProperty}'`,
      [{ path: source.bodyProperty, message: "not allowed for this method" }],
    );
  }

  // Fill {placeholders} in the path from the path inputs.
  const pathInputs = new Set(
    source.parameters.filter((p) => p.in === "path").map((p) => p.name),
  );
  const path = source.path.replace(/\{([^}]+)\}/g, (_whole, name: string) => {
    if (
      !pathInputs.has(name) ||
      args[name] === undefined ||
      args[name] === null
    ) {
      throw new AppError(
        400,
        "invalid_arguments",
        `path: missing value for {${name}}`,
        [{ path: name, message: "required for the URL path" }],
      );
    }
    return encodePathValue(String(args[name]), name);
  });

  let url: URL;
  try {
    url = new URL(source.serverUrl.replace(/\/+$/, "") + path);
  } catch {
    throw new AppError(
      400,
      "invalid_url",
      "the base URL and path do not make a valid URL",
    );
  }
  if (url.username || url.password) {
    throw new AppError(
      400,
      "invalid_url",
      "put credentials in the vault, not in the URL",
    );
  }

  const query = new URLSearchParams(url.search);
  for (const p of source.parameters) {
    if (p.in === "query") appendQuery(query, p.name, args[p.name]);
  }

  const headers: Record<string, string> = {
    accept: "application/json, */*;q=0.5",
    "user-agent": "toolsmith/0.1",
  };

  // Credentials from the vault.
  const displayQuery = new URLSearchParams(query);
  if (secret?.type === "apiKey") {
    if (secret.in === "header")
      headers[secret.name.toLowerCase()] = secret.value;
    else {
      query.set(secret.name, secret.value);
      displayQuery.set(secret.name, REDACTED);
    }
  } else if (secret?.type === "bearer") {
    headers["authorization"] = `Bearer ${secret.token}`;
  } else if (secret?.type === "basic") {
    headers["authorization"] =
      "Basic " +
      Buffer.from(`${secret.username}:${secret.password}`).toString("base64");
  }

  let body: string | undefined;
  if (source.bodyProperty && args[source.bodyProperty] !== undefined) {
    const value = args[source.bodyProperty];
    const type = source.bodyContentType ?? "application/json";
    if (/json/i.test(type)) {
      body = JSON.stringify(value);
      headers["content-type"] = "application/json";
    } else if (/x-www-form-urlencoded/i.test(type)) {
      const form = new URLSearchParams();
      if (value && typeof value === "object") {
        for (const [k, v] of Object.entries(value)) appendQuery(form, k, v);
      }
      body = form.toString();
      headers["content-type"] = "application/x-www-form-urlencoded";
    } else if (/^text\//i.test(type)) {
      body = String(value);
      headers["content-type"] = type;
    } else {
      throw new AppError(
        400,
        "unsupported_body",
        `request bodies of type ${type} are not supported yet`,
      );
    }
  }

  const displayHeaders = { ...headers };
  if (secret?.type === "apiKey" && secret.in === "header") {
    displayHeaders[secret.name.toLowerCase()] = REDACTED;
  } else if (secret?.type === "bearer" || secret?.type === "basic") {
    displayHeaders["authorization"] = REDACTED;
  }

  const base = new URL(url);
  url.search = query.toString();
  base.search = displayQuery.toString();
  return {
    url,
    displayUrl: base.toString(),
    method: source.method.toUpperCase(),
    headers,
    displayHeaders,
    body,
  };
}

// --- Output hygiene ---

function scrub(
  text: string,
  needles: string[],
  patterns: RegExp[] = [],
): string {
  let out = text;
  for (const needle of needles) {
    if (needle.length >= 8) out = out.split(needle).join(REDACTED);
  }
  // Then any mix of plain and escaped characters (see `sensitivePatterns`).
  for (const pattern of patterns) out = out.replace(pattern, REDACTED);
  return out;
}

/**
 * Turns the body bytes into text using the charset the upstream declared (or
 * a byte-order mark), so a credential repeated in UTF-16 or Latin-1 is found
 * as text and scrubbed. An unknown charset is read as UTF-8.
 */
function decodeBody(bytes: Buffer, contentType: string | null): string {
  let label = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "")?.[1];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) label = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = "utf-16be";
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

/**
 * Reads the response up to `MAX_RESPONSE_BYTES` plus `margin` more bytes.
 * The extra margin lets a credential that straddles the size limit be seen
 * whole and scrubbed before the body is cut (see `cutAtLimit`).
 */
async function readCapped(
  response: Awaited<ReturnType<typeof undiciFetch>>,
  margin: number,
) {
  if (!response.body) return { text: "", overflow: false };
  const limit = MAX_RESPONSE_BYTES + margin;
  const chunks: Buffer[] = [];
  let size = 0;
  let overflow = false;
  for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > limit) {
      chunks.push(
        Buffer.from(chunk).subarray(0, chunk.length - (size - limit)),
      );
      overflow = true;
      break;
    }
    chunks.push(Buffer.from(chunk));
  }
  return {
    text: decodeBody(
      Buffer.concat(chunks),
      response.headers.get("content-type"),
    ),
    overflow,
  };
}

/**
 * Cuts an already-scrubbed body to the size limit. The read stopped at an
 * arbitrary byte, so the end may hold the first part of a credential that was
 * never complete enough to match; any such trailing fragment is removed too.
 */
function cutAtLimit(scrubbed: string, needles: string[]) {
  let text = scrubbed;
  let removed = true;
  while (removed) {
    removed = false;
    for (const needle of needles) {
      for (let k = Math.min(needle.length - 1, text.length); k >= 1; k--) {
        if (text.endsWith(needle.slice(0, k))) {
          text = text.slice(0, text.length - k);
          removed = true;
          break;
        }
      }
    }
  }
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= MAX_RESPONSE_BYTES) return { text, truncated: true };
  return {
    text: bytes.subarray(0, MAX_RESPONSE_BYTES).toString("utf8"),
    truncated: true,
  };
}

/**
 * Calls a REST tool's upstream API.
 *
 * Arguments are checked against the tool's input schema first. The
 * credential (if any) is applied here and exists only for the duration of the
 * call; anything in the response or URL that contains it is replaced before
 * the result is returned.
 */
export async function executeRest(
  def: ToolDefinition,
  args: Record<string, unknown>,
  secret: SecretPayload | null,
  options: RestOptions = {},
): Promise<RestResult> {
  validateArguments(def, args);
  const request = buildRequest(def, args, secret);
  const allowPrivate =
    options.allowPrivate ?? process.env["ALLOW_PRIVATE_UPSTREAMS"] === "1";
  const needles = secret ? sensitiveStrings(secret) : [];
  const patterns = secret ? sensitivePatterns(secret) : [];

  // A literal IP address skips name lookup, so check it directly.
  if (
    net.isIP(request.url.hostname.replace(/^\[|\]$/g, "")) !== 0 &&
    !allowPrivate
  ) {
    if (isBlockedAddress(request.url.hostname.replace(/^\[|\]$/g, "")))
      throw blockedError();
  }

  const { agent, state } = makeAgent(allowPrivate);
  const started = Date.now();
  try {
    const response = await undiciFetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
      dispatcher: agent,
    });
    const margin = needles.reduce((m, n) => Math.max(m, n.length * 12), 0) + 16;
    const { text, overflow } = await readCapped(response, margin);
    const headers: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      if (key !== "set-cookie") headers[key] = scrub(value, needles, patterns);
    });
    // Scrub the whole buffer first, then cut, so a credential across the
    // size limit cannot leak its first part.
    const scrubbed = scrub(text, needles, patterns);
    const overLimit =
      overflow || Buffer.byteLength(scrubbed) > MAX_RESPONSE_BYTES;
    const body = overLimit
      ? cutAtLimit(scrubbed, needles)
      : { text: scrubbed, truncated: false };
    return {
      status: response.status,
      headers,
      body: body.text,
      truncated: body.truncated,
      requestUrl: scrub(request.displayUrl, needles, patterns),
      method: request.method,
      durationMs: Date.now() - started,
      requestHeaders: Object.fromEntries(
        Object.entries(request.displayHeaders).map(([k, v]) => [
          k,
          scrub(v, needles),
        ]),
      ),
      requestBody:
        request.body === undefined
          ? null
          : scrub(request.body, needles).slice(0, 64 * 1024),
    };
  } catch (e) {
    if (e instanceof AppError) throw e;
    const cause = (e as { cause?: { message?: string; code?: string } }).cause;
    if (state.sawBlocked) throw blockedError();
    if (
      (e as Error).name === "TimeoutError" ||
      (e as Error).name === "AbortError"
    ) {
      throw new AppError(
        502,
        "upstream_timeout",
        "the upstream did not answer within 30 seconds",
      );
    }
    // Never include the URL or message text here: either could carry a credential.
    throw new AppError(
      502,
      "upstream_unreachable",
      `could not reach the upstream${cause?.code ? ` (${cause.code})` : ""}`,
    );
  } finally {
    await agent.close();
  }
}
