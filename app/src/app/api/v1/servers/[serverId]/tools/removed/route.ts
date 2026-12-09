import { handle, withWarnings } from "@/server/rest";
import { listRemovedTools } from "@/server/services";

/** Tools taken off this server that can still be restored. */
export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, async ({ db, caller }) =>
    (await listRemovedTools(db, caller, serverId)).map(withWarnings),
  );
}
