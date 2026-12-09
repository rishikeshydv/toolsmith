import { handle } from "@/server/rest";
import { createTool, listTools } from "@/server/services";

type Params = { params: Promise<{ serverId: string }> };

export async function GET(request: Request, { params }: Params) {
  const { serverId } = await params;
  return handle(request, ({ db, caller }) => listTools(db, caller, serverId));
}

export async function POST(request: Request, { params }: Params) {
  const { serverId } = await params;
  return handle(
    request,
    ({ db, caller, body }) => createTool(db, caller, serverId, body),
    201,
  );
}
