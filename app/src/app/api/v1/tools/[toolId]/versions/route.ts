import { handle } from "@/server/rest";
import { listToolVersions } from "@/server/services";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ toolId: string }> },
) {
  const { toolId } = await params;
  return handle(request, ({ db, caller }) =>
    listToolVersions(db, caller, toolId),
  );
}
