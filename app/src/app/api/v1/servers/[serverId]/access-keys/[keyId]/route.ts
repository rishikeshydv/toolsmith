import { handle } from "@/server/rest";
import { revokeAccessKey } from "@/server/publish-service";

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ serverId: string; keyId: string }> },
) {
  const { serverId, keyId } = await params;
  return handle(request, ({ db, caller }) =>
    revokeAccessKey(db, caller, serverId, keyId),
  );
}
