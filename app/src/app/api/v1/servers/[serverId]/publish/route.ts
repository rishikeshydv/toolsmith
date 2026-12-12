import { handle } from "@/server/rest";
import { publishServer } from "@/server/publish-service";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(
    request,
    ({ db, caller }) => publishServer(db, caller, serverId),
    201,
  );
}
