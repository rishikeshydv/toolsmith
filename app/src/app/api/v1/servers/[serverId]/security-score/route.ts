import { handle } from "@/server/rest";
import { getSecurityScore } from "@/server/security-service";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ serverId: string }> },
) {
  const { serverId } = await params;
  return handle(request, ({ db, caller }) =>
    getSecurityScore(db, caller, serverId),
  );
}
