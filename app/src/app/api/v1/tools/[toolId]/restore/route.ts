import { handle, withWarnings } from "@/server/rest";
import { restoreTool } from "@/server/services";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ toolId: string }> },
) {
  const { toolId } = await params;
  return handle(request, async ({ db, caller }) =>
    withWarnings(await restoreTool(db, caller, toolId)),
  );
}
