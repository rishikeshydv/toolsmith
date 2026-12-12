import { handle } from "@/server/rest";
import { rollbackServer } from "@/server/publish-service";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    rollbackServer(db, caller, serverId, body),
  );
}
