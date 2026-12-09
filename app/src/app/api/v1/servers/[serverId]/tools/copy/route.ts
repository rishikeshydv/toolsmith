import { handle, withWarnings } from "@/server/rest";
import { copyTool } from "@/server/services";

/**
 * Body: {"fromToolId": "...", "name": "optional new name"}. Copies a tool from
 * another server in the same workspace onto this one.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(
    request,
    async ({ db, caller, body }) =>
      withWarnings(await copyTool(db, caller, serverId, body)),
    201,
  );
}
