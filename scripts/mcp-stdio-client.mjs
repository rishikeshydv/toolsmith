// A tiny MCP client for checking an exported project over standard input/output, built on the official
// MCP TypeScript SDK that the exported project itself installs.
// Usage: node scripts/mcp-stdio-client.mjs <project-dir> list
//        node scripts/mcp-stdio-client.mjs <project-dir> call <tool> '<json arguments>'
// `list` prints one tool name per line. `call` prints the result text and exits 1 if the tool reported an error.
// The server is started with the environment of this process (that is how credentials reach it).
import path from "node:path";
import { pathToFileURL } from "node:url";

const [dir, command, tool, rawArgs] = process.argv.slice(2);
if (!dir || !["list", "call"].includes(command) || (command === "call" && !tool)) {
  console.error("usage: mcp-stdio-client.mjs <project-dir> list | call <tool> '<json>'");
  process.exit(2);
}
const sdk = (file) =>
  import(pathToFileURL(path.resolve(dir, "node_modules/@modelcontextprotocol/sdk", file)).href);
const { Client } = await sdk("dist/esm/client/index.js");
const { StdioClientTransport } = await sdk("dist/esm/client/stdio.js");

const transport = new StdioClientTransport({
  command: "node",
  args: ["server.js"],
  cwd: path.resolve(dir),
  env: { ...process.env },
  stderr: "ignore",
});
const client = new Client({ name: "toolsmith-check", version: "1" });
try {
  await client.connect(transport);
  if (command === "list") {
    const { tools } = await client.listTools();
    console.log(tools.map((t) => t.name).sort().join("\n"));
  } else {
    const result = await client.callTool({ name: tool, arguments: JSON.parse(rawArgs ?? "{}") });
    console.log(result.content.map((c) => c.text).join("\n"));
    if (result.isError) process.exitCode = 1;
  }
} finally {
  await client.close();
}
