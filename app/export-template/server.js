// An MCP server exported from Toolsmith.
//
//   npm install
//   cp .env.example .env      # then fill in the credentials
//   npm start                 # speaks MCP over standard input/output
//   npm run start:http        # Streamable HTTP on 127.0.0.1:3333 (needs MCP_AUTH_TOKEN)
//
// It behaves like the playground in Toolsmith: the same tool definitions, the
// same argument checks, the same requests, and answers in the same shape.
// Credentials are read from environment variables; none are stored in this
// project. See README.md.

import { spawn } from "node:child_process";
import { timingSafeEqual, createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";
import { needlesFor, scrubAndCut } from "./scrub.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

const root = path.dirname(fileURLToPath(import.meta.url));
try {
  process.loadEnvFile(path.join(root, ".env"));
} catch {
  // No .env file: the variables may come from the environment itself.
}

const TIMEOUT_MS = 30_000;
const PYTHON_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_ARGUMENT_BYTES = 1024 * 1024;
const REDACTED = "[redacted]";

const manifest = JSON.parse(
  readFileSync(path.join(root, "tools.json"), "utf8"),
);
const secretConfig = JSON.parse(
  readFileSync(path.join(root, "secrets.json"), "utf8"),
);
const tools = new Map(manifest.tools.map((t) => [t.name, t]));

// --- Checking arguments (JSON Schema 2020-12, like the playground) ---

const Ajv = Ajv2020.default ?? Ajv2020;
const ajv = new Ajv({ strict: false, allErrors: true });
const validators = new Map();

function validateArguments(def, args) {
  let validate = validators.get(def.name);
  if (!validate) {
    try {
      validate = ajv.compile(def.inputSchema);
    } catch (e) {
      return `this tool's input schema cannot be used: ${e.message}`;
    }
    validators.set(def.name, validate);
  }
  if (validate(args)) return null;
  return (validate.errors ?? [])
    .slice(0, 20)
    .map((e) => {
      const where =
        e.instancePath.replace(/^\//, "").replace(/\//g, ".") ||
        e.params?.missingProperty ||
        "";
      return where ? `${where}: ${e.message}` : (e.message ?? "invalid");
    })
    .join("; ");
}

// --- Credentials from the environment ---

function readSecret(authRef) {
  const name = authRef.slice("secret:".length);
  const config = secretConfig[name];
  if (!config) return { error: `the credential '${name}' is not configured` };
  const values = {};
  for (const [field, variable] of Object.entries(config.env)) {
    const value = process.env[variable];
    if (value === undefined || value === "") {
      return {
        error: `set the environment variable ${variable} (credential '${name}')`,
      };
    }
    values[field] = value;
  }
  return { secret: { ...config.meta, type: config.type, ...values } };
}

// --- REST tools ---

function appendQuery(params, name, value) {
  if (value === undefined || value === null) return;
  if (Array.isArray(value)) {
    for (const v of value) appendQuery(params, name, v);
  } else if (typeof value === "object") {
    params.append(name, JSON.stringify(value));
  } else {
    params.append(name, String(value));
  }
}

function encodePathValue(value, name) {
  if (value === "." || value === "..") {
    throw new Error(`${name}: a path value cannot be '.' or '..'`);
  }
  return encodeURIComponent(value);
}

function buildRequest(def, args, secret) {
  const source = def.source;
  if (!source.serverUrl || !/^https?:\/\//i.test(source.serverUrl)) {
    throw new Error("this tool has no base URL (http or https)");
  }
  if (source.method === "trace")
    throw new Error("TRACE requests are not supported");
  if (
    (source.method === "get" || source.method === "head") &&
    source.bodyProperty &&
    args[source.bodyProperty] !== undefined
  ) {
    throw new Error(
      `a ${source.method.toUpperCase()} request cannot carry a body; remove '${source.bodyProperty}'`,
    );
  }
  const pathInputs = new Set(
    source.parameters.filter((p) => p.in === "path").map((p) => p.name),
  );
  const urlPath = source.path.replace(/\{([^}]+)\}/g, (_whole, name) => {
    if (
      !pathInputs.has(name) ||
      args[name] === undefined ||
      args[name] === null
    ) {
      throw new Error(`path: missing value for {${name}}`);
    }
    return encodePathValue(String(args[name]), name);
  });
  const url = new URL(source.serverUrl.replace(/\/+$/, "") + urlPath);
  if (url.username || url.password) {
    throw new Error("put credentials in the environment, not in the URL");
  }
  const query = new URLSearchParams(url.search);
  for (const p of source.parameters) {
    if (p.in === "query") appendQuery(query, p.name, args[p.name]);
  }
  const headers = {
    accept: "application/json, */*;q=0.5",
    "user-agent": "toolsmith-export/0.1",
  };
  if (secret?.type === "apiKey") {
    if (secret.in === "header")
      headers[secret.name.toLowerCase()] = secret.value;
    else query.set(secret.name, secret.value);
  } else if (secret?.type === "bearer") {
    headers["authorization"] = `Bearer ${secret.token}`;
  } else if (secret?.type === "basic") {
    headers["authorization"] =
      "Basic " +
      Buffer.from(`${secret.username}:${secret.password}`).toString("base64");
  }
  let body;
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
      throw new Error(`request bodies of type ${type} are not supported yet`);
    }
  }
  url.search = query.toString();
  return { url, method: source.method.toUpperCase(), headers, body };
}

function decodeBody(bytes, contentType) {
  let label = /charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? "")?.[1];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) label = "utf-16le";
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) label = "utf-16be";
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return bytes.toString("utf8");
  }
}

async function runRest(def, args) {
  let secret = null;
  if (def.authRef) {
    const read = readSecret(def.authRef);
    if (read.error) return { isError: true, text: read.error };
    secret = read.secret;
  }
  // The very same scrubber and list of spellings the app uses (scrub.js).
  const needles = secret ? needlesFor(secret) : [];
  let request;
  try {
    request = buildRequest(def, args, secret);
  } catch (e) {
    return { isError: true, text: e.message };
  }
  try {
    const response = await fetch(request.url, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: "manual",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const margin = needles.reduce((m, n) => Math.max(m, n.length * 24), 0) + 16;
    const limit = MAX_RESPONSE_BYTES + margin;
    const chunks = [];
    let size = 0;
    let overflow = false;
    if (response.body) {
      for await (const chunk of response.body) {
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
    }
    const body = scrubAndCut(
      decodeBody(Buffer.concat(chunks), response.headers.get("content-type")),
      needles,
      REDACTED,
      MAX_RESPONSE_BYTES,
      overflow,
      margin,
    );
    return {
      isError: response.status >= 400,
      text: `HTTP ${response.status}\n${body.text}${body.truncated ? "\n[output was cut short]" : ""}`,
    };
  } catch (e) {
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      return {
        isError: true,
        text: "the upstream did not answer within 30 seconds",
      };
    }
    const code = e?.cause?.code;
    // Never include the URL or the message: either could carry a credential.
    return {
      isError: true,
      text: `could not reach the upstream${code ? ` (${code})` : ""}`,
    };
  }
}

// --- Tools that live in an upstream MCP server ---

/** The credential as headers; only header-based secrets fit an MCP upstream. */
function mcpHeaders(secret) {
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
  throw new Error(
    "an MCP upstream takes its credential in a header: use a bearer, basic or header API-key secret",
  );
}

/** A fetch that never follows a redirect and cuts a reply that is far too long. */
function mcpFetch(input, init) {
  const signals = [AbortSignal.timeout(TIMEOUT_MS)];
  if (init?.signal) signals.push(init.signal);
  return fetch(input, {
    ...init,
    redirect: "manual",
    signal: AbortSignal.any(signals),
  }).then((response) => {
    if (response.status >= 300 && response.status < 400) {
      throw new Error("the upstream answered with a redirect");
    }
    if (!response.body) return response;
    let size = 0;
    const capped = response.body.pipeThrough(
      new TransformStream({
        transform(chunk, controller) {
          size += chunk.length;
          if (size > 8 * MAX_RESPONSE_BYTES) {
            controller.error(new Error("the upstream's reply is too large"));
            return;
          }
          controller.enqueue(chunk);
        },
      }),
    );
    return new Response(capped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  });
}

async function runMcp(def, args) {
  const source = def.source;
  let secret = null;
  if (def.authRef) {
    const read = readSecret(def.authRef);
    if (read.error) return { isError: true, text: read.error };
    secret = read.secret;
  }
  const needles = secret ? needlesFor(secret) : [];
  let headers;
  let url;
  try {
    headers = mcpHeaders(secret);
    url = new URL(source.upstreamUrl);
  } catch (e) {
    return {
      isError: true,
      text:
        e instanceof TypeError
          ? "this tool has no valid upstream address"
          : e.message,
    };
  }
  if (url.username || url.password) {
    return {
      isError: true,
      text: "put credentials in the environment, not in the upstream address",
    };
  }
  const client = new Client({
    name: String(manifest.name),
    version: String(manifest.version),
  });
  let transport;
  const margin = needles.reduce((m, n) => Math.max(m, n.length * 24), 0) + 16;
  const cut = (text, limit) =>
    scrubAndCut(text, needles, REDACTED, limit, false, margin);
  try {
    transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers },
      fetch: mcpFetch,
    });
    await client.connect(transport);
    const reply = await client.callTool(
      { name: source.upstreamTool, arguments: args },
      undefined,
      { timeout: TIMEOUT_MS },
    );
    const parts = [];
    for (const item of reply.content ?? []) {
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
    const body = cut(text, MAX_RESPONSE_BYTES);
    return {
      isError: reply.isError === true,
      text: `${body.text}${body.truncated ? "\n[output was cut short]" : ""}`,
    };
  } catch (e) {
    if (e instanceof McpError) {
      const said = String(e.message).replace(/^(MCP error -?\d+:\s*)+/, "");
      return {
        isError: true,
        text: cut(`the upstream reported an error: ${said}`, 4000).text,
      };
    }
    if (e?.name === "TimeoutError" || e?.name === "AbortError") {
      return {
        isError: true,
        text: "the upstream did not answer within 30 seconds",
      };
    }
    if (e?.code === 401 || e?.code === 403) {
      return {
        isError: true,
        text: `the upstream refused the credential (HTTP ${e.code})`,
      };
    }
    const code = e?.cause?.code;
    // Never include the address or the message: either could carry a credential.
    return {
      isError: true,
      text: `could not reach the upstream${code ? ` (${code})` : ""}`,
    };
  } finally {
    // End the session on a server that keeps them (a no-op on a stateless one).
    await transport?.terminateSession().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
}

// --- Python tools ---

const pythonDir = path.join(root, "python");
const packagesDir = path.join(root, "python_packages");
const pythonFiles = [];
(function collect(dir, prefix) {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) collect(full, rel);
    else if (rel !== "__toolsmith_harness__.py") {
      pythonFiles.push({ path: rel, content: readFileSync(full, "utf8") });
    }
  }
})(pythonDir, "");
const harness = existsSync(path.join(pythonDir, "__toolsmith_harness__.py"))
  ? readFileSync(path.join(pythonDir, "__toolsmith_harness__.py"), "utf8")
  : "";

function killGroup(child) {
  try {
    if (child.pid) process.kill(-child.pid, "SIGKILL");
  } catch {
    // already gone
  }
}

async function runPython(def, args) {
  const source = def.source;
  const dir = mkdtempSync(path.join(tmpdir(), "toolsmith-run-"));
  try {
    for (const file of pythonFiles) {
      const target = path.join(dir, file.path);
      mkdirSync(path.dirname(target), { recursive: true });
      writeFileSync(target, file.content);
    }
    writeFileSync(path.join(dir, "__toolsmith_harness__.py"), harness);
    writeFileSync(
      path.join(dir, "request.json"),
      JSON.stringify({
        file: source.file,
        function: source.function,
        deps_path: existsSync(packagesDir) ? packagesDir : null,
        arguments: args,
        limits: {
          cpu_seconds: Math.ceil(PYTHON_TIMEOUT_MS / 1000) + 1,
          file_bytes: 10 * 1024 * 1024,
          memory_bytes: 512 * 1024 * 1024,
        },
      }),
    );
    const child = spawn(
      process.env.PYTHON ?? "python3",
      ["-I", "-S", "-B", "-X", "utf8", "__toolsmith_harness__.py"],
      // Its own process group, so nothing it starts can outlive the call.
      {
        cwd: dir,
        env: {},
        stdio: ["ignore", "ignore", "ignore"],
        detached: true,
      },
    );
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        killGroup(child);
        resolve("timeout");
      }, PYTHON_TIMEOUT_MS);
      child.on("error", () => {
        clearTimeout(timer);
        resolve("start");
      });
      child.on("exit", () => {
        clearTimeout(timer);
        killGroup(child);
        resolve("exit");
      });
    });
    if (outcome === "timeout") {
      return {
        isError: true,
        text: "TimeoutError: the tool ran for more than 10 seconds",
      };
    }
    if (outcome === "start") {
      return {
        isError: true,
        text: "could not start Python; set PYTHON to a Python 3 program",
      };
    }
    let result;
    try {
      const resultFile = path.join(dir, "result.json");
      if (!statSync(resultFile).isFile()) throw new Error("not a file");
      if (statSync(resultFile).size > MAX_RESPONSE_BYTES) {
        return { isError: true, text: "the result is larger than 1 MB" };
      }
      result = JSON.parse(readFileSync(resultFile, "utf8"));
    } catch {
      return { isError: true, text: "the tool stopped without a result" };
    }
    if (result.ok)
      return { isError: false, text: JSON.stringify(result.result) };
    return {
      isError: true,
      text: `${result.error?.type ?? "Error"}: ${result.error?.message ?? "the tool failed"}`,
    };
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // a scratch folder that cannot be removed must not fail the call
    }
  }
}

// --- MCP ---

async function callTool(name, args) {
  const def = tools.get(name);
  if (!def) return { isError: true, text: "tool not found" };
  if (JSON.stringify(args).length > MAX_ARGUMENT_BYTES) {
    return { isError: true, text: "the arguments are too large" };
  }
  const problem = validateArguments(def, args);
  if (problem) return { isError: true, text: problem };
  if (def.executionType === "python") return runPython(def, args);
  if (def.executionType === "mcp") return runMcp(def, args);
  return runRest(def, args);
}

function makeServer() {
  const server = new Server(
    { name: manifest.name, version: String(manifest.version) },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: manifest.tools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const result = await callTool(
      request.params.name,
      request.params.arguments ?? {},
    );
    return {
      isError: result.isError,
      content: [{ type: "text", text: result.text }],
    };
  });
  return server;
}

function argValue(flag, fallback) {
  const at = process.argv.indexOf(flag);
  return at >= 0 && process.argv[at + 1] ? process.argv[at + 1] : fallback;
}

async function main() {
  if (!process.argv.includes("--http")) {
    await makeServer().connect(new StdioServerTransport());
    console.error(`${manifest.name}: MCP server running on stdio`);
    return;
  }
  const token = process.env.MCP_AUTH_TOKEN;
  if (!token) {
    console.error(
      "Set MCP_AUTH_TOKEN (a long random string) to run with --http.",
    );
    process.exit(1);
  }
  const expected = createHash("sha256").update(`Bearer ${token}`).digest();
  const host = argValue("--host", "127.0.0.1");
  const port = Number(argValue("--port", process.env.PORT ?? "3333"));
  const http = createServer(async (req, res) => {
    const presented = createHash("sha256")
      .update(req.headers.authorization ?? "")
      .digest();
    if (req.url?.split("?")[0] !== "/mcp") {
      res.writeHead(404).end();
      return;
    }
    // Stateless: there is no stream to open and nothing to delete.
    if (req.method !== "POST") {
      res.writeHead(405, { allow: "POST" }).end();
      return;
    }
    if (!timingSafeEqual(presented, expected)) {
      res.writeHead(401, { "www-authenticate": "Bearer" }).end();
      return;
    }
    let size = 0;
    const chunks = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2 * MAX_ARGUMENT_BYTES) {
        res.writeHead(413, { connection: "close" }).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    }
    let parsed;
    try {
      parsed = chunks.length
        ? JSON.parse(Buffer.concat(chunks).toString("utf8"))
        : undefined;
    } catch {
      res.writeHead(400).end();
      return;
    }
    // One server and transport per request: nothing is kept between requests.
    const server = makeServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, parsed);
  });
  http.listen(port, host, () => {
    console.error(`${manifest.name}: MCP server on http://${host}:${port}/mcp`);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
