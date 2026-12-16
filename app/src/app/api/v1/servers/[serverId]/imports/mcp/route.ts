import { handle } from "@/server/rest";
import { importFromUpstream } from "@/server/mcp-service";

/** Body: {"url": "https://host/mcp"}. Imports the tools of an MCP server (Streamable HTTP). */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    importFromUpstream(db, caller, serverId, (body ?? {}) as { url: string }),
  );
}
