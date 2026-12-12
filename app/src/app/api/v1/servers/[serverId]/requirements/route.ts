import { handle } from "@/server/rest";
import { setRequirements } from "@/server/publish-service";

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller, body }) =>
    setRequirements(db, caller, serverId, body),
  );
}
