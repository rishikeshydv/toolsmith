import { zipSync, strToU8 } from "fflate";
import { and, eq, inArray } from "drizzle-orm";
import { referencedPythonFiles } from "../../shared/python-files";
import type { ToolDefinition } from "../../shared/tool-definition";
import type { Db } from "../db";
import { secrets } from "../db/schema";
import { getServer, getServerFiles, listTools, type Caller } from "../services";
import { HARNESS_PY, SCRUB_JS, SERVER_JS } from "./template-source";

/** Exact versions the exported project depends on (kept in step with the app's own). */
const MCP_SDK_VERSION = "1.32.2";
const AJV_VERSION = "8.20.0";

export interface ExportedProject {
  /** Folder and download name, from the server's name. */
  slug: string;
  /** Path (inside the folder) to file text. */
  files: Record<string, string>;
}

interface SecretConfig {
  type: string;
  meta: Record<string, string>;
  /** Which environment variable holds each part of the credential. */
  env: Record<string, string>;
}

const FIELDS: Record<string, string[]> = {
  bearer: ["token"],
  apiKey: ["value"],
  basic: ["username", "password"],
};

export function slugOf(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
  return slug || "toolsmith-server";
}

/** `TS_SECRET_<NAME>_<FIELD>`, with names that would clash told apart. */
function envNames(secretNames: string[]): Map<string, string> {
  const taken = new Set<string>();
  const result = new Map<string, string>();
  for (const name of [...secretNames].sort()) {
    const base = `TS_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    let prefix = base;
    for (let n = 2; taken.has(prefix); n += 1) prefix = `${base}_${n}`;
    taken.add(prefix);
    result.set(name, prefix);
  }
  return result;
}

function describeSecrets(
  defs: ToolDefinition[],
  rows: { name: string; type: string; publicMeta: unknown }[],
) {
  const used = [
    ...new Set(
      defs.flatMap((d) =>
        d.authRef ? [d.authRef.slice("secret:".length)] : [],
      ),
    ),
  ].sort();
  const prefixes = envNames(used);
  const config: Record<string, SecretConfig> = {};
  const usedBy = new Map<string, string[]>();
  for (const d of defs) {
    if (!d.authRef) continue;
    const name = d.authRef.slice("secret:".length);
    usedBy.set(name, [...(usedBy.get(name) ?? []), d.name]);
  }
  for (const name of used) {
    const row = rows.find((r) => r.name === name);
    if (!row) continue; // the tool will say the credential is not configured
    const fields = FIELDS[row.type] ?? [];
    config[name] = {
      type: row.type,
      meta: (row.publicMeta ?? {}) as Record<string, string>,
      env: Object.fromEntries(
        fields.map((f) => [f, `${prefixes.get(name)}_${f.toUpperCase()}`]),
      ),
    };
  }
  return { config, usedBy };
}

function readme(
  slug: string,
  name: string,
  defs: ToolDefinition[],
  config: Record<string, SecretConfig>,
  usedBy: Map<string, string[]>,
  requirements: string[],
  hasPython: boolean,
): string {
  const lines: string[] = [];
  lines.push(`# ${name.replace(/\s+/g, " ").trim()}`, "");
  lines.push(
    "An MCP server exported from Toolsmith. It behaves like the playground: the same tools, the same argument checks, the same requests, and answers in the same shape.",
    "",
    "## Run it",
    "",
    "Needs Node.js 22.12 or newer" +
      (hasPython ? " and Python 3.10 or newer (for the Python tools)." : "."),
    "",
    "```sh",
    "npm install",
    ...(hasPython && requirements.length > 0
      ? ["npm run setup:python   # installs the pinned Python packages"]
      : []),
    "cp .env.example .env     # then fill in the values (see below)",
    "npm start                # MCP over standard input/output",
    "```",
    "",
  );
  const clean = lines;
  clean.push(
    "To use it from an MCP client that starts programs (for example Claude Desktop), add:",
    "",
    "```json",
    JSON.stringify(
      {
        mcpServers: {
          [slug]: {
            command: "node",
            args: ["/full/path/to/" + slug + "/server.js"],
          },
        },
      },
      null,
      2,
    ),
    "```",
    "",
    "To serve it over HTTP instead (Streamable HTTP, one request at a time, no sessions):",
    "",
    "```sh",
    "MCP_AUTH_TOKEN=$(openssl rand -hex 32) npm run start:http   # http://127.0.0.1:3333/mcp",
    "```",
    "",
    "HTTP mode refuses to start without `MCP_AUTH_TOKEN`; clients send it as `Authorization: Bearer <token>`. It listens on 127.0.0.1 by default; put it behind HTTPS before exposing it.",
    "",
    "## Credentials",
    "",
  );
  if (Object.keys(config).length === 0) {
    clean.push("None of the tools needs a credential.", "");
  } else {
    clean.push(
      "Credentials are read from environment variables (or from a `.env` file next to `server.js`, which `.gitignore` keeps out of version control). This project contains no credential values.",
      "",
      "| Variable | Part | Credential | Used by |",
      "| --- | --- | --- | --- |",
    );
    for (const [secret, c] of Object.entries(config)) {
      for (const [field, variable] of Object.entries(c.env)) {
        clean.push(
          `| \`${variable}\` | ${field} | ${secret} (${c.type}) | ${(usedBy.get(secret) ?? []).join(", ")} |`,
        );
      }
    }
    clean.push("");
  }
  clean.push(
    "## Tools",
    "",
    "| Tool | Kind | What it does |",
    "| --- | --- | --- |",
  );
  for (const d of defs) {
    clean.push(
      `| \`${d.name}\` | ${d.executionType} | ${d.description.replace(/\|/g, "\\|").replace(/\s+/g, " ")} |`,
    );
  }
  clean.push("");
  const upstreams = new Map<
    string,
    { tools: string[]; secret: string | null }
  >();
  for (const d of defs) {
    if (d.source?.kind !== "mcp") continue;
    const entry = upstreams.get(d.source.upstreamUrl) ?? {
      tools: [],
      secret: null,
    };
    entry.tools.push(d.name);
    if (d.authRef) entry.secret = d.authRef.slice("secret:".length);
    upstreams.set(d.source.upstreamUrl, entry);
  }
  if (upstreams.size > 0) {
    clean.push(
      "## Upstream MCP servers",
      "",
      "These tools do not run here: each call is forwarded to the MCP server that owns the tool, which must be running and reachable from this machine. Nothing of it is hosted in this project.",
      "",
      "| Address | Tools | Credential variables |",
      "| --- | --- | --- |",
    );
    for (const [address, entry] of upstreams) {
      const variables = entry.secret
        ? Object.values(config[entry.secret]?.env ?? {})
            .map((v) => `\`${v}\``)
            .join(", ") || "not configured"
        : "none";
      clean.push(
        `| \`${address}\` | ${entry.tools.map((t) => `\`${t}\``).join(", ")} | ${variables} |`,
      );
    }
    clean.push("");
  }
  if (hasPython) {
    clean.push(
      "## About the Python tools",
      "",
      "Only the Python files your tools use are in `python/`: a tool's own file, and every uploaded file whose name appears on an import line or inside a quoted string of a file that is used, followed all the way down (and each used folder's `__init__.py`). A file loaded by a name built from pieces, or found by scanning a folder, may be missing, and a tool that does that can answer differently here than on Toolsmith: add the file's name as plain text (for example in a comment string such as `\"helper\"`) in the tool's file, or import it by name.",
      "",
      "Python tools run in a separate `python3 -I` process with an empty environment, a scratch folder that is deleted afterwards, and CPU, file-size and memory limits. **Unlike in Toolsmith, nothing confines the file system or the network:** the code can do whatever your user can. Run an exported server with Python tools in a container (a `Dockerfile` is included: non-root user, no credentials baked in) or on a machine where that is acceptable.",
      "",
    );
    if (requirements.length > 0) {
      clean.push(
        "The packages the Python tools may import are pinned in `requirements.txt` (exact versions, wheels only, no dependencies pulled in: the list is complete). `npm run setup:python` installs them into `python_packages/`.",
        "",
      );
    }
  }
  clean.push(
    "## Container",
    "",
    "```sh",
    `docker build -t ${slug} .`,
    `docker run --rm -p 3333:3333 --env-file .env -e MCP_AUTH_TOKEN=... ${slug}`,
    "```",
    "",
    "## Differences from Toolsmith",
    "",
    "- Regular-expression `pattern`s in input schemas are checked with the JavaScript engine here, not the linear-time engine Toolsmith uses; a hostile pattern could be slow.",
    "- Requests to private and loopback addresses are not blocked here (they are in Toolsmith's hosted playground), because the server runs on your own machine.",
    "- There are no per-user limits or queues: calls run as they arrive.",
    "",
  );
  return clean.join("\n");
}

function dockerfile(hasPython: boolean, requirements: string[]): string {
  const python = hasPython
    ? [
        "RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip && rm -rf /var/lib/apt/lists/*",
      ]
    : [];
  const packages =
    hasPython && requirements.length > 0
      ? [
          "RUN python3 -m pip install --break-system-packages --no-cache-dir --target python_packages --no-deps --only-binary=:all: -r requirements.txt",
        ]
      : [];
  return [
    "FROM node:22-slim",
    ...python,
    "WORKDIR /app",
    "COPY package.json ./",
    "RUN npm install --omit=dev",
    "COPY . .",
    ...packages,
    "# No credentials are baked in: pass them with --env-file or -e at run time.",
    "USER node",
    "EXPOSE 3333",
    'CMD ["node", "server.js", "--http", "--host", "0.0.0.0"]',
    "",
  ].join("\n");
}

/** Builds the files of a ready-to-run Node.js MCP project for a server. No credential values go in. */
export async function buildExport(
  db: Db,
  caller: Caller,
  serverId: string,
): Promise<ExportedProject> {
  const server = await getServer(db, caller, serverId);
  const records = await listTools(db, caller, serverId);
  const defs = records.map((r) => r.definition);
  const pythonFiles = await getServerFiles(db, caller, serverId);
  const hasPython = defs.some((d) => d.executionType === "python");
  const requirements = hasPython
    ? ((server.requirements as string[] | null) ?? [])
    : [];

  const names = [
    ...new Set(
      defs.flatMap((d) =>
        d.authRef ? [d.authRef.slice("secret:".length)] : [],
      ),
    ),
  ];
  // Only the name, type and public facts are read; never the credential.
  const rows =
    names.length === 0
      ? []
      : await db
          .select({
            name: secrets.name,
            type: secrets.type,
            publicMeta: secrets.publicMeta,
          })
          .from(secrets)
          .where(
            and(
              eq(secrets.workspaceId, server.workspaceId),
              inArray(secrets.name, names),
            ),
          );
  const { config, usedBy } = describeSecrets(defs, rows);

  const slug = slugOf(server.name);
  const files: Record<string, string> = {};
  files["package.json"] =
    JSON.stringify(
      {
        name: slug,
        version: "1.0.0",
        private: true,
        type: "module",
        description: `MCP server exported from Toolsmith: ${server.name}`,
        engines: { node: ">=22.12" },
        scripts: {
          start: "node server.js",
          "start:http": "node server.js --http",
          ...(hasPython && requirements.length > 0
            ? {
                "setup:python":
                  "python3 -m pip install --target python_packages --no-deps --only-binary=:all: -r requirements.txt",
              }
            : {}),
        },
        dependencies: {
          "@modelcontextprotocol/sdk": MCP_SDK_VERSION,
          ajv: AJV_VERSION,
        },
      },
      null,
      2,
    ) + "\n";
  files["server.js"] = SERVER_JS;
  files["scrub.js"] = SCRUB_JS;
  files["tools.json"] =
    JSON.stringify({ name: slug, version: 1, tools: defs }, null, 2) + "\n";
  files["secrets.json"] = JSON.stringify(config, null, 2) + "\n";
  const variables = Object.values(config).flatMap((c) => Object.values(c.env));
  files[".env.example"] = [
    "# Copy to .env and fill in. Never commit .env.",
    ...variables.map((v) => `${v}=`),
    "# Required for `npm run start:http`: a long random string clients send as a bearer token.",
    "MCP_AUTH_TOKEN=",
    ...(hasPython
      ? ["# Which Python 3 program runs the Python tools.", "# PYTHON=python3"]
      : []),
    "",
  ].join("\n");
  files[".gitignore"] = ".env\nnode_modules/\npython_packages/\n";
  files["Dockerfile"] = dockerfile(hasPython, requirements);
  files[".dockerignore"] = ".env\nnode_modules/\npython_packages/\n";
  if (hasPython) {
    const used = referencedPythonFiles(defs, pythonFiles);
    for (const f of pythonFiles) {
      if (used.has(f.path)) files[`python/${f.path}`] = f.content;
    }
    files["python/__toolsmith_harness__.py"] = HARNESS_PY;
    if (requirements.length > 0) {
      files["requirements.txt"] = requirements.join("\n") + "\n";
    }
  }
  files["README.md"] = readme(
    slug,
    server.name,
    defs,
    config,
    usedBy,
    requirements,
    hasPython,
  );
  return { slug, files };
}

/** Packs a project into a zip with everything inside one folder. */
export function zipProject(project: ExportedProject): Uint8Array {
  const entries: Record<string, Uint8Array> = {};
  for (const [file, text] of Object.entries(project.files)) {
    entries[`${project.slug}/${file}`] = strToU8(text);
  }
  return zipSync(entries, { level: 6 });
}
