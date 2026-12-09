import { getChat } from "@/server/chat/service";
import { handle } from "@/server/rest";

/** A stored chat: the conversation, and every tool call with its trace. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string; runId: string }> },
) {
  const { serverId, runId } = await params;
  return handle(request, ({ db, caller }) =>
    getChat(db, caller, serverId, runId),
  );
}
