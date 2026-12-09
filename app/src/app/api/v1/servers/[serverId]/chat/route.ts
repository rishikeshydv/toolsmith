import { sendChatMessage } from "@/server/chat/service";
import { handle } from "@/server/rest";

/**
 * Body: {"model": "claude-sonnet-5-5", "message": "...", "runId": "optional"}.
 * Sends one message. The model may call this server's tools; every call is in
 * the returned `trace`. Needs ANTHROPIC_API_KEY on the server.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    sendChatMessage(db, caller, serverId, body),
  );
}
