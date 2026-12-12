import { handle } from "@/server/rest";
import { listVersions } from "@/server/publish-service";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller }) =>
    listVersions(db, caller, serverId),
  );
}
