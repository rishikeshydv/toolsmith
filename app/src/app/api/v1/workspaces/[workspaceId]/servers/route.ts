import { handle } from "@/server/rest";
import { createServer, listServers } from "@/server/services";

type Params = { params: Promise<{ workspaceId: string }> };

export async function GET(request: Request, { params }: Params) {
  const { workspaceId } = await params;
  return handle(request, ({ db, caller }) =>
    listServers(db, caller, workspaceId),
  );
}

export async function POST(request: Request, { params }: Params) {
  const { workspaceId } = await params;
  return handle(
    request,
    ({ db, caller, body }) => createServer(db, caller, workspaceId, body),
    201,
  );
}
