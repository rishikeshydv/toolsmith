import { handle } from "@/server/rest";
import { createAccessKey, listAccessKeys } from "@/server/publish-service";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller }) =>
    listAccessKeys(db, caller, serverId),
  );
}

export async function POST(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(
    request,
    ({ db, caller, body }) => createAccessKey(db, caller, serverId, body),
    201,
  );
}
