import { handle } from "@/server/rest";
import { previewUpstream, type UpstreamInput } from "@/server/mcp-service";

/**
 * Body: {"url": "https://host/mcp", "secret": "vault-name"}.
 * Lists what an MCP server offers, without saving anything.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    previewUpstream(db, caller, serverId, (body ?? {}) as UpstreamInput),
  );
}
