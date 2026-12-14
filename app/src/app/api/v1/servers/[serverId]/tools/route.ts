import { handle, withWarnings } from "@/server/rest";
import { createTool, listTools } from "@/server/services";

type Params = { params: Promise<{ serverId: string }> };

export async function GET(request: Request, { params }: Params) {
  const { serverId } = await params;
  return handle(request, async ({ db, caller }) =>
    (await listTools(db, caller, serverId, { includeSuggested: true })).map(
      withWarnings,
    ),
  );
}

export async function POST(request: Request, { params }: Params) {
  const { serverId } = await params;
  return handle(
    request,
    async ({ db, caller, body }) =>
      withWarnings(await createTool(db, caller, serverId, body)),
    201,
  );
}
