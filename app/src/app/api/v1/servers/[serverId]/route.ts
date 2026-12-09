import { handle } from "@/server/rest";
import { getServer } from "@/server/services";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller }) => getServer(db, caller, serverId));
}
