import { handle } from "@/server/rest";
import { refreshUpstream } from "@/server/mcp-service";

/**
 * Body: {"url": "https://host/mcp"}. Compares the server's current tools with the
 * stored ones. New and changed tools wait to be accepted; nothing else changes.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    refreshUpstream(
      db,
      caller,
      serverId,
      (body ?? {}) as { url: string; secret?: string },
    ),
  );
}
