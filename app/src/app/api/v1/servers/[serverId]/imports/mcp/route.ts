import { handle } from "@/server/rest";
import { importFromUpstream, type UpstreamInput } from "@/server/mcp-service";

/**
 * Body: {"url": "https://host/mcp", "secret": "vault-name", "tools": ["a", "b"]}.
 * Imports the tools of an MCP server (Streamable HTTP); `secret` and `tools` are optional.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    importFromUpstream(db, caller, serverId, (body ?? {}) as UpstreamInput),
  );
}
